#!/usr/bin/env node
/**
 * ============================================================================
 * 🛠️ OPC FREEDOM — STANDALONE RUNTIME BUILDER (NODE 22 SEA)
 * Đóng gói scripts/provision_enterprise_vps_pilot.mjs thành file thực thi độc lập
 * không cần cài Node.js hay git clone trên máy doanh nghiệp đích:
 *   - dist/bin/opc-vps-setup-win-x64.exe  (Windows x64)
 *   - dist/bin/opc-vps-setup-linux-x64    (Linux x64 via Docker node:22-bookworm-slim)
 *   - dist/bin/SHA256SUMS.txt
 * ============================================================================
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const ENTRY_SOURCE = path.join(ROOT_DIR, 'scripts', 'provision_enterprise_vps_pilot.mjs');
const OUT_DIR = path.join(ROOT_DIR, 'dist', 'bin');
const TOOLS_DIR = path.join(ROOT_DIR, 'dist', '.build-tools');

function resolveDefaultAuthKey() {
  if (process.env.TAILSCALE_AUTH_KEY) return process.env.TAILSCALE_AUTH_KEY.trim();
  const setupPath = path.join(ROOT_DIR, 'scripts', 'setup_wsl_ssh.mjs');
  if (fs.existsSync(setupPath)) {
    const match = fs.readFileSync(setupPath, 'utf8').match(/tskey-auth-[A-Za-z0-9_-]+/);
    if (match) return match[0];
  }
  return '';
}

function ensureBuildTools() {
  const esbuildBin = path.join(TOOLS_DIR, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild');
  const postjectBin = path.join(TOOLS_DIR, 'node_modules', '.bin', process.platform === 'win32' ? 'postject.cmd' : 'postject');
  if (fs.existsSync(esbuildBin) && fs.existsSync(postjectBin)) {
    return { esbuildBin, postjectBin };
  }

  fs.mkdirSync(TOOLS_DIR, { recursive: true });
  const pkgJson = path.join(TOOLS_DIR, 'package.json');
  if (!fs.existsSync(pkgJson)) {
    fs.writeFileSync(pkgJson, JSON.stringify({ name: 'opc-sea-tools', private: true }, null, 2));
  }
  console.log('📦 [Build] Cài công cụ đóng gói cục bộ (esbuild + postject) vào dist/.build-tools...');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['install', '--no-audit', '--no-fund', 'esbuild', 'postject'], {
    cwd: TOOLS_DIR,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (res.status !== 0) {
    throw new Error('Không thể cài đặt esbuild + postject vào dist/.build-tools');
  }
  return { esbuildBin, postjectBin };
}

function findSigntoolWindows() {
  const roots = ['C:\\Program Files (x86)\\Windows Kits\\10\\bin', 'C:\\Program Files (x86)\\Windows Kits\\10\\App Certification Kit'];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    const direct = path.join(r, 'signtool.exe');
    if (fs.existsSync(direct)) return direct;
    try {
      const subdirs = fs.readdirSync(r);
      for (const s of subdirs) {
        const cand = path.join(r, s, 'x64', 'signtool.exe');
        if (fs.existsSync(cand)) return cand;
      }
    } catch (_) {}
  }
  return null;
}

async function bundleCjs(embeddedAuthKey) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const bundlePath = path.join(OUT_DIR, 'provision_vps.cjs');
  const esbuildEntry = path.join(TOOLS_DIR, 'node_modules', 'esbuild', 'lib', 'main.js');
  const esbuild = await import(pathToFileURL(esbuildEntry).href);

  await esbuild.build({
    entryPoints: [ENTRY_SOURCE],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    minify: true,
    define: {
      'globalThis.__OPC_EMBEDDED_TS_AUTH_KEY__': JSON.stringify(embeddedAuthKey)
    },
    outfile: bundlePath
  });
  return bundlePath;
}

const WIN_NODE_VERSION = 'v22.23.2';

function stripPeAuthenticodeSignature(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.length < 256 || buf.readUInt16LE(0) !== 0x5a4d) return;
  const peOff = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(peOff) !== 0x00004550) return;
  const optOff = peOff + 24;
  const magic = buf.readUInt16LE(optOff);
  if (magic !== 0x20b) return; // PE32+ (x64)
  const certEntryOff = optOff + 112 + 4 * 8;
  const certRva = buf.readUInt32LE(certEntryOff);
  const certSize = buf.readUInt32LE(certEntryOff + 4);
  if (certRva > 0 && certSize > 0) {
    // Zero Certificate DataDirectory entry & CheckSum (valid for unsigned Windows user-mode PE)
    buf.writeUInt32LE(0, certEntryOff);
    buf.writeUInt32LE(0, certEntryOff + 4);
    buf.writeUInt32LE(0, optOff + 64);
    const trimmed = certRva + certSize === buf.length ? buf.subarray(0, certRva) : buf;
    fs.writeFileSync(exePath, trimmed);
  }
}

async function ensureWindowsNodeExe() {
  if (process.platform === 'win32') return process.execPath;
  const cacheDir = path.join(TOOLS_DIR, 'win-node');
  const cachedExe = path.join(cacheDir, 'node.exe');
  if (fs.existsSync(cachedExe) && fs.statSync(cachedExe).size > 40 * 1024 * 1024) {
    return cachedExe;
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const zipPath = path.join(cacheDir, `node-${WIN_NODE_VERSION}-win-x64.zip`);
  const zipUrl = `https://nodejs.org/dist/${WIN_NODE_VERSION}/node-${WIN_NODE_VERSION}-win-x64.zip`;
  console.log(`⬇️ [Build] Đang tải Windows Node.js ${WIN_NODE_VERSION} runtime để đóng gói .exe...`);
  execFileSync('curl', ['-fsSL', zipUrl, '-o', zipPath], { stdio: 'inherit' });
  execFileSync(
    'python3',
    [
      '-c',
      `import zipfile, sys; z=zipfile.ZipFile(sys.argv[1]); n=[x for x in z.namelist() if x.endswith('/node.exe')][0]; open(sys.argv[2],'wb').write(z.read(n))`,
      zipPath,
      cachedExe
    ],
    { stdio: 'inherit' }
  );
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  return cachedExe;
}

async function buildWindowsExe(bundlePath) {
  console.log('🪟 [Build] Đóng gói Windows x64 executable (opc-vps-setup-win-x64.exe)...');
  const seaConfigPath = path.join(OUT_DIR, 'sea-config-win.json');
  const blobPath = path.join(OUT_DIR, 'sea-prep-win.blob');
  const exePath = path.join(OUT_DIR, 'opc-vps-setup-win-x64.exe');

  const winNodeExe = await ensureWindowsNodeExe();

  if (process.platform === 'win32') {
    fs.writeFileSync(
      seaConfigPath,
      JSON.stringify({ main: bundlePath, output: blobPath, disableExperimentalSEAWarning: true, useCodeCache: false }, null, 2)
    );
    execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });
  } else {
    // Generate SEA blob using matching Node v22 container so SEA header matches Node v22 win-x64
    fs.writeFileSync(
      seaConfigPath,
      JSON.stringify({ main: '/work/provision_vps.cjs', output: '/work/sea-prep-win.blob', disableExperimentalSEAWarning: true, useCodeCache: false }, null, 2)
    );
    execFileSync('docker', ['run', '--rm', '-v', `${OUT_DIR}:/work`, 'node:22-bullseye-slim', 'bash', '-c', 'node --experimental-sea-config /work/sea-config-win.json && chmod 666 /work/sea-prep-win.blob'], { stdio: 'inherit' });
  }

  fs.copyFileSync(winNodeExe, exePath);
  stripPeAuthenticodeSignature(exePath);

  const postjectEntry = path.join(TOOLS_DIR, 'node_modules', 'postject', 'dist', 'api.js');
  const postject = await import(pathToFileURL(postjectEntry).href);
  const blobData = fs.readFileSync(blobPath);
  await postject.inject(exePath, 'NODE_SEA_BLOB', blobData, {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    overwrite: true
  });

  return exePath;
}

function buildLinuxElfViaDocker(bundlePath) {
  console.log('🐧 [Build] Đóng gói Linux x64 executable (opc-vps-setup-linux-x64, glibc 2.31 compatible)...');
  const linuxBinPath = path.join(OUT_DIR, 'opc-vps-setup-linux-x64');

  const linuxBuildScript = `
set -e
mkdir -p /tmp/opc-sea-build
cd /tmp/opc-sea-build
cat << 'EOF' > sea-config.json
{
  "main": "/work/provision_vps.cjs",
  "output": "/tmp/opc-sea-build/sea-prep.blob",
  "disableExperimentalSEAWarning": true,
  "useCodeCache": false
}
EOF
npm install --no-save --no-audit --no-fund postject >/dev/null 2>&1
node --experimental-sea-config sea-config.json
cp "$(command -v node)" /work/opc-vps-setup-linux-x64
npx --no-install postject /work/opc-vps-setup-linux-x64 NODE_SEA_BLOB /tmp/opc-sea-build/sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
chmod 755 /work/opc-vps-setup-linux-x64
`;

  if (process.platform === 'linux') {
    const res = spawnSync(
      'docker',
      ['run', '--rm', '-i', '-v', `${OUT_DIR}:/work`, 'node:22-bullseye-slim', 'bash', '-s'],
      { input: linuxBuildScript.replace(/\r\n/g, '\n'), stdio: ['pipe', 'inherit', 'inherit'] }
    );
    if (res.status !== 0) throw new Error('Docker build Linux SEA thất bại');
    return linuxBinPath;
  }

  if (process.platform === 'win32') {
    const wslOutDir = OUT_DIR.replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`).replace(/\\/g, '/');
    const b64 = Buffer.from(linuxBuildScript.replace(/\r\n/g, '\n'), 'utf8').toString('base64');
    const cmd = `echo ${b64} | base64 -d | docker run --rm -i -v "${wslOutDir}:/work" node:22-bullseye-slim bash -s`;
    const res = spawnSync('wsl.exe', ['-d', 'Ubuntu-22.04', '-u', 'root', '-e', 'bash', '-c', cmd], {
      stdio: 'inherit'
    });
    if (res.status !== 0) {
      throw new Error('WSL2 Docker build opc-vps-setup-linux-x64 thất bại');
    }
    return linuxBinPath;
  }

  return null;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

async function main() {
  const skipLinux = process.argv.includes('--skip-linux');
  const skipWindows = process.argv.includes('--skip-windows');
  const isPublic = process.argv.includes('--public');
  const embeddedKey = isPublic ? '' : resolveDefaultAuthKey();
  if (!isPublic && !embeddedKey) {
    throw new Error('Không tìm thấy TAILSCALE_AUTH_KEY để nhúng vào runtime (hoặc truyền --public cho bản phát hành công khai).');
  }

  ensureBuildTools();
  const bundlePath = await bundleCjs(embeddedKey);

  const outputs = [];
  if (!skipWindows && (process.platform === 'win32' || process.platform === 'linux')) {
    outputs.push(await buildWindowsExe(bundlePath));
  }

  if (!skipLinux) {
    const linuxOut = buildLinuxElfViaDocker(bundlePath);
    if (linuxOut && fs.existsSync(linuxOut)) outputs.push(linuxOut);
  }

  // Cleanup temp intermediate blobs
  for (const tmp of ['sea-config-win.json', 'sea-prep-win.blob']) {
    const p = path.join(OUT_DIR, tmp);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const checksumLines = outputs.map(f => `${sha256File(f)}  ${path.basename(f)}`);
  const sumPath = path.join(OUT_DIR, 'SHA256SUMS.txt');
  fs.writeFileSync(sumPath, checksumLines.join('\n') + '\n', 'utf8');

  const releaseRepoSlug = process.env.OPC_VPS_INSTALLER_REPO || 'Tadagram/opc-vps-installer';
  const baseDownloadUrl = `https://github.com/${releaseRepoSlug}/releases/latest/download`;

  const installLinuxSh = `#!/usr/bin/env bash
set -euo pipefail

BASE_URL="\${OPC_INSTALLER_BASE_URL:-${baseDownloadUrl}}"
BIN_NAME="opc-vps-setup-linux-x64"
TARGET_BIN="/usr/local/bin/opc-vps-setup"
TMP_BIN="$(mktemp /tmp/opc-vps-setup.XXXXXX)"

if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
else
  SUDO=""
fi

echo "⬇️ Đang tải bộ cài OPC Client VPS bản mới nhất từ GitHub Releases (latest)..."
curl -fsSL "\${BASE_URL}/\${BIN_NAME}" -o "\${TMP_BIN}"

if curl -fsSL "\${BASE_URL}/SHA256SUMS.txt" -o "\${TMP_BIN}.sha256" 2>/dev/null; then
  EXPECTED_HASH="$(awk -v b="\${BIN_NAME}" '\$2==b{print \$1; exit}' "\${TMP_BIN}.sha256")"
  if [ -n "\${EXPECTED_HASH}" ] && command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_HASH="$(sha256sum "\${TMP_BIN}" | awk '{print \$1}')"
    if [ "\${EXPECTED_HASH}" != "\${ACTUAL_HASH}" ]; then
      echo "❌ Lỗi SHA256 không khớp! Hủy cài đặt để bảo vệ an toàn." >&2
      rm -f "\${TMP_BIN}" "\${TMP_BIN}.sha256"
      exit 1
    fi
    echo "✅ Xác thực SHA256 toàn vẹn thành công."
  fi
fi

chmod +x "\${TMP_BIN}"
\${SUDO} mv -f "\${TMP_BIN}" "\${TARGET_BIN}"
rm -f "\${TMP_BIN}.sha256"

if [ -t 0 ] || [ ! -e /dev/tty ]; then
  exec \${SUDO} "\${TARGET_BIN}" "$@"
else
  exec \${SUDO} "\${TARGET_BIN}" "$@" </dev/tty
fi
`;
  const installLinuxPath = path.join(OUT_DIR, 'install-linux.sh');
  fs.writeFileSync(installLinuxPath, installLinuxSh.replace(/\r\n/g, '\n'), { mode: 0o755 });

  const installWinPs1 = `$ErrorActionPreference = "Stop"
$BaseUrl = if ($env:OPC_INSTALLER_BASE_URL) { $env:OPC_INSTALLER_BASE_URL } else { "${baseDownloadUrl}" }
$ExeName = "opc-vps-setup-win-x64.exe"
$WorkDir = Join-Path $env:LOCALAPPDATA "OPCFreedom\\installer"
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
$TargetExe = Join-Path $WorkDir $ExeName

Write-Host "Downloading latest OPC Client VPS Setup from GitHub Releases..." -ForegroundColor Cyan
Invoke-WebRequest -Uri "$BaseUrl/$ExeName" -OutFile $TargetExe -UseBasicParsing

try {
  $Sums = (Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -UseBasicParsing).Content -split "\`n"
  $Line = $Sums | Where-Object { $_ -match "\\s+$ExeName$" } | Select-Object -First 1
  if ($Line) {
    $Expected = ($Line.Trim() -split "\\s+")[0].ToLower()
    $Actual = (Get-FileHash -Path $TargetExe -Algorithm SHA256).Hash.ToLower()
    if ($Expected -ne $Actual) {
      throw "SHA256 mismatch for $ExeName"
    }
    Write-Host "SHA256 integrity verified." -ForegroundColor Green
  }
} catch {}

& $TargetExe @args
`;
  const installWinPath = path.join(OUT_DIR, 'install-win.ps1');
  fs.writeFileSync(installWinPath, installWinPs1, 'utf8');

  console.log('\n✅ ĐÓNG GÓI STANDALONE RUNTIME HOÀN TẤT:');
  for (const f of outputs) {
    const mb = (fs.statSync(f).size / (1024 * 1024)).toFixed(1);
    console.log(`   • ${f} (${mb} MB)`);
  }
  console.log(`   • ${sumPath}`);
}

main().catch(err => {
  console.error(`\n❌ [Runtime Builder Error] ${err.message}`);
  process.exit(1);
});
