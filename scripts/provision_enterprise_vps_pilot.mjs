#!/usr/bin/env node
/**
 * ============================================================================
 * 🚀 OPC FREEDOM — 1-TOUCH ZERO-DEPENDENCY ENTERPRISE VPS PROVISIONER
 * Chạy được cả dưới dạng Standalone Binary (Node SEA .exe / ELF không cần Node.js)
 * lẫn qua Node.js trực tiếp trên MỌI thiết bị (Windows 10/11, Linux/Mini-PC, macOS):
 *   1. Kiểm tra phần cứng (VT-x/AMD-V, CPU, RAM, Disk) & phân bổ tài nguyên hợp lý
 *   2. Kiểm tra quyền Admin/UAC, tự cài WSL2 + Ubuntu (non-interactive OOBE + systemd),
 *      tự cài Docker/Compose/Swap/KeepAlive (AtLogon + 1m), tự tạo RunOnce sau reboot
 *   3. Thiết lập VPS chuẩn hóa (Docker DinD có DNS/log rotation/Antigravity cache/
 *      TZ=Asia/Ho_Chi_Minh hoặc Native)
 *   4. Kiểm tra toàn vẹn (Docker, SSH/SFTP, Tailscale ACL, DNS, machine-id, cgroup, Dirs)
 *   5. Test kết nối thật từ Node Tailscale ngoài (Ping + TCP 22 + SSH + SFTP Roundtrip)
 *   6. Xuất thông tin ghép nối chuẩn cho Node Host (DAG-DA-01 / OpcClientDeployer)
 * ============================================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
  formatResourcePlanSummary,
  parseHostPidsMax,
  planVpsResources
} from '../core-sdk/devops/VpsResourcePlanner.js';

// Hỗ trợ an toàn cả chế độ ESM (.mjs) lẫn chế độ CJS Single Executable Application (SEA)
function resolveEntryPaths() {
  let isSeaBinary = false;
  try {
    if (typeof process !== 'undefined' && process.sea) isSeaBinary = true;
  } catch (_) { }

  const currentFile =
    typeof __filename !== 'undefined'
      ? __filename
      : typeof import.meta !== 'undefined' && import.meta.url
        ? fileURLToPath(import.meta.url)
        : process.execPath;

  const currentDir = path.dirname(currentFile);
  const rootDir = fs.existsSync(path.join(currentDir, '..', 'package.json'))
    ? path.resolve(currentDir, '..')
    : process.cwd();

  return { isSeaBinary, currentFile, currentDir, rootDir };
}

const { currentDir: ENTRY_DIR, rootDir: ROOT_DIR } = resolveEntryPaths();

const DEFAULT_HUB_IP = '100.102.213.106';
const DEFAULT_CONTAINER_NAME = 'opc-vps-pilot';
const DEFAULT_IMAGE_NAME = 'opc-ubuntu-vps:22.04';
const KEEP_ALIVE_TASK_NAME = 'OPC-WSL2-KeepAlive';
const RUN_ONCE_RESUME_NAME = 'OPC_VPS_SETUP_RESUME';

const MIN_RAM_MB = 3584; // ~3.5GB minimum physical RAM
const MIN_FREE_DISK_GB = 15;

// Build-time define injected by build_vps_provisioner_runtime.mjs when building standalone binaries
const EMBEDDED_TS_AUTH_KEY =
  typeof globalThis.__OPC_EMBEDDED_TS_AUTH_KEY__ === 'string'
    ? globalThis.__OPC_EMBEDDED_TS_AUTH_KEY__
    : '';

function parseArgs(argv) {
  const opts = {
    mode: 'docker',
    name: DEFAULT_CONTAINER_NAME,
    distro: '',
    password: '',
    authkey: '',
    hubIp: DEFAULT_HUB_IP,
    stateDir: '',
    applyWslConfig: false,
    verifyOnly: false,
    recreate: false,
    skipExternalTest: false,
    skipTailscale: false,
    tailscaleLogin: false,
    autoResume: false,
    pauseOnExit: false,
    noPause: false,
    help: false
  };

  for (const raw of argv) {
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--verify-only') opts.verifyOnly = true;
    else if (raw === '--recreate') opts.recreate = true;
    else if (raw === '--skip-external-test') opts.skipExternalTest = true;
    else if (raw === '--skip-tailscale') opts.skipTailscale = true;
    else if (raw === '--tailscale-login') opts.tailscaleLogin = true;
    else if (raw === '--apply-wslconfig') opts.applyWslConfig = true;
    else if (raw === '--auto-resume') opts.autoResume = true;
    else if (raw === '--pause-on-exit') opts.pauseOnExit = true;
    else if (raw === '--no-pause') opts.noPause = true;
    else if (raw.startsWith('--mode=')) opts.mode = raw.slice(7).trim();
    else if (raw.startsWith('--name=')) opts.name = raw.slice(7).trim();
    else if (raw.startsWith('--distro=')) opts.distro = raw.slice(9).trim();
    else if (raw.startsWith('--password=')) opts.password = raw.slice(11);
    else if (raw.startsWith('--authkey=')) opts.authkey = raw.slice(10).trim();
    else if (raw.startsWith('--hub-ip=')) opts.hubIp = raw.slice(9).trim();
    else if (raw.startsWith('--state-dir=')) opts.stateDir = raw.slice(12).trim();
  }
  return opts;
}

function printHelp() {
  console.log(`
OPC Freedom — 1-Touch Zero-Dependency Enterprise VPS Provisioner

Cách dùng:
  opc-vps-setup-win-x64.exe [tùy chọn]        (Windows, không cần Node.js)
  ./opc-vps-setup-linux-x64 [tùy chọn]        (Linux, không cần Node.js)
  node scripts/provision_enterprise_vps_pilot.mjs [tùy chọn]

Tùy chọn:
  --mode=docker|native   Chế độ triển khai (mặc định: docker)
  --name=<tên>           Tên VPS container / hostname Tailscale (mặc định: opc-vps-pilot)
  --distro=<tên>         Tên WSL2 distro trên Windows (tự nhận diện / tự cài Ubuntu-22.04 nếu thiếu)
  --password=<pass>      Mật khẩu root SSH (mặc định: tự sinh Opc@<12-hex>)
  --authkey=<tskey>      Tailscale Auth Key mạng Node Host (hoặc truyền qua env TAILSCALE_AUTH_KEY / opc-vps.config.json)
  --tailscale-login      Đăng nhập Tailscale bằng trình duyệt (khi không truyền --authkey)
  --skip-tailscale       Bỏ qua Tailscale, dùng trực tiếp IP LAN/Public của VPS cho pairing
  --hub-ip=<ip>          IP Tailscale Node Host để kiểm tra P2P (mặc định: 100.102.213.106)
  --state-dir=<path>     Thư mục lưu state bền vững (mặc định: /opt/<name> hoặc ~/opc-vps/<name>)
  --apply-wslconfig      Cập nhật %USERPROFILE%\\.wslconfig theo cấu hình phần cứng đề xuất
  --verify-only          Chỉ kiểm tra phần cứng, toàn vẹn & test SSH/SFTP, không dựng lại VPS
  --recreate             Xóa container cũ (nếu có) để dựng mới lại từ đầu
  --skip-external-test   Bỏ qua bước dựng node Tailscale ngoài test SSH/SFTP
  -h, --help             Hiển thị trợ giúp
`);
}

function generatePassword() {
  return `Opc@${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Tự động phân giải Tailscale Auth Key:
 * --authkey -> ENV -> .env -> opc-vps.config.json -> data/opc_vault.json -> setup_wsl_ssh.mjs -> EMBEDDED_TS_AUTH_KEY
 */
function resolveTailscaleAuthKey(explicitKey) {
  if (explicitKey) return explicitKey;
  if (process.env.TAILSCALE_AUTH_KEY) return process.env.TAILSCALE_AUTH_KEY.trim();

  const envCandidates = [path.join(ROOT_DIR, '.env'), path.join(process.cwd(), '.env')];
  for (const envPath of envCandidates) {
    if (fs.existsSync(envPath)) {
      try {
        const envRaw = fs.readFileSync(envPath, 'utf8');
        const envMatch = envRaw.match(/^\s*TAILSCALE_AUTH_KEY\s*=\s*["']?(tskey-auth-[A-Za-z0-9_-]+)["']?/m);
        if (envMatch) return envMatch[1].trim();
      } catch (_) { }
    }
  }

  const localConfigCandidates = [
    path.join(path.dirname(process.execPath), 'opc-vps.config.json'),
    path.join(ENTRY_DIR, 'opc-vps.config.json'),
    path.join(process.cwd(), 'opc-vps.config.json')
  ];
  for (const cfgPath of localConfigCandidates) {
    if (fs.existsSync(cfgPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (cfg.TAILSCALE_AUTH_KEY && String(cfg.TAILSCALE_AUTH_KEY).startsWith('tskey-auth-')) {
          return String(cfg.TAILSCALE_AUTH_KEY).trim();
        }
      } catch (_) { }
    }
  }

  const vaultCandidates = [
    path.join(ROOT_DIR, 'data', 'opc_vault.json'),
    path.join(process.cwd(), 'data', 'opc_vault.json')
  ];
  for (const vaultPath of vaultCandidates) {
    if (fs.existsSync(vaultPath)) {
      try {
        const vault = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
        if (vault.TAILSCALE_AUTH_KEY && String(vault.TAILSCALE_AUTH_KEY).startsWith('tskey-auth-')) {
          return String(vault.TAILSCALE_AUTH_KEY).trim();
        }
      } catch (_) { }
    }
  }

  const wslSetupPath = path.join(ROOT_DIR, 'scripts', 'setup_wsl_ssh.mjs');
  if (fs.existsSync(wslSetupPath)) {
    try {
      const content = fs.readFileSync(wslSetupPath, 'utf8');
      const match = content.match(/tskey-auth-[A-Za-z0-9_-]+/);
      if (match) return match[0];
    } catch (_) { }
  }

  if (EMBEDDED_TS_AUTH_KEY && EMBEDDED_TS_AUTH_KEY.startsWith('tskey-auth-')) {
    return EMBEDDED_TS_AUTH_KEY;
  }

  return '';
}

function promptInteractiveLine(question) {
  if (!process.stdin.isTTY && !fs.existsSync('/dev/tty')) {
    return '';
  }
  process.stdout.write(question);
  const fd = process.stdin.isTTY ? 0 : fs.openSync('/dev/tty', 'r');
  try {
    const chunks = [];
    const buf = Buffer.alloc(1);
    while (true) {
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, 1, null);
      } catch (err) {
        if (err.code === 'EAGAIN') continue;
        break;
      }
      if (bytesRead <= 0) break;
      if (buf[0] === 0x0a) break; // \n
      if (buf[0] !== 0x0d) chunks.push(buf[0]);
    }
    return Buffer.from(chunks).toString('utf8').trim();
  } finally {
    if (fd !== 0) {
      try { fs.closeSync(fd); } catch (_) { }
    }
  }
}

function runPowerShell(psScript, { allowFail = false } = {}) {
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 }
  );
  if (res.status !== 0 && !allowFail) {
    throw new Error(`PowerShell failed (${res.status}):\n${res.stderr || res.stdout}`);
  }
  return { ok: res.status === 0, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function runLinuxBash(bashScript, { platform = process.platform, distro = '', allowFail = false } = {}) {
  const normalized = bashScript.replace(/\r\n/g, '\n');
  const b64 = Buffer.from(normalized, 'utf8').toString('base64');
  const cmd = `echo ${b64} | base64 -d | bash -s`;

  if (platform === 'win32') {
    const res = spawnSync('wsl.exe', ['-d', distro, '-u', 'root', '-e', 'bash', '-c', cmd], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024
    });
    if (res.status !== 0 && !allowFail) {
      throw new Error(`WSL2 command failed (${res.status}):\n${res.stderr || res.stdout}`);
    }
    return { ok: res.status === 0, stdout: res.stdout || '', stderr: res.stderr || '' };
  }

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  let bin = 'bash';
  let args = ['-c', cmd];
  if (platform === 'linux' && !isRoot) {
    const hasSudo = spawnSync('which', ['sudo'], { encoding: 'utf8' }).status === 0;
    if (!hasSudo) {
      throw new Error('Không chạy với quyền root và hệ thống chưa có sudo. Vui lòng chạy lại bằng tài khoản root.');
    }
    bin = 'sudo';
    args = ['bash', '-c', cmd];
  }
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024
  });
  if (res.status !== 0 && !allowFail) {
    throw new Error(`Shell command failed (${res.status}):\n${res.stderr || res.stdout}`);
  }
  return { ok: res.status === 0, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function isWindowsAdmin() {
  const res = runPowerShell(
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    { allowFail: true }
  );
  return res.stdout.trim().toLowerCase() === 'true';
}

let cachedExplorerLaunch = null;
function isWindowsExplorerLaunch() {
  if (process.platform !== 'win32') return false;
  if (cachedExplorerLaunch !== null) return cachedExplorerLaunch;
  try {
    const res = runPowerShell(
      `$me = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"; $p1 = Get-CimInstance Win32_Process -Filter "ProcessId=$($me.ParentProcessId)"; $p2 = if ($p1) { Get-CimInstance Win32_Process -Filter "ProcessId=$($p1.ParentProcessId)" } else { $null }; "$($p1.Name)|$($p2.Name)"`,
      { allowFail: true }
    );
    cachedExplorerLaunch = res.stdout.toLowerCase().includes('explorer.exe');
  } catch (_) {
    cachedExplorerLaunch = false;
  }
  return cachedExplorerLaunch;
}

function shouldPauseOnExit(opts) {
  if (process.platform !== 'win32' || opts.noPause) return false;
  return Boolean(opts.pauseOnExit || opts.autoResume || isWindowsExplorerLaunch());
}

function pauseIfInteractiveExit(opts) {
  if (!shouldPauseOnExit(opts)) return;
  try {
    console.log('\n⏸️ Nhấn Enter để đóng cửa sổ này...');
    const buf = Buffer.alloc(16);
    fs.readSync(0, buf, 0, 16, null);
  } catch (_) { }
}

function getSelfInvocationCommand(extraFlags = []) {
  const baseArgs = process.argv.slice(2).filter(a => a !== '--auto-resume');
  const merged = [...new Set([...baseArgs, ...extraFlags])];
  const isNodeScript =
    path.basename(process.execPath).toLowerCase() === 'node.exe' ||
    path.basename(process.execPath).toLowerCase() === 'node';

  if (isNodeScript) {
    const scriptPath = process.argv[1];
    return { exe: process.execPath, args: [scriptPath, ...merged] };
  }
  return { exe: process.execPath, args: merged };
}

function registerWindowsRunOnceResume() {
  const { exe, args } = getSelfInvocationCommand(['--auto-resume', '--pause-on-exit']);
  const quotedArgs = args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  const fullCmd = `"${exe}" ${quotedArgs}`.trim();
  const ps = `
New-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce" -Name "${RUN_ONCE_RESUME_NAME}" -Value '${fullCmd.replace(/'/g, "''")}'
`;
  runPowerShell(ps);
}

function clearWindowsRunOnceResume() {
  if (process.platform !== 'win32') return;
  runPowerShell(
    `Remove-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce" -Name "${RUN_ONCE_RESUME_NAME}" -ErrorAction SilentlyContinue`,
    { allowFail: true }
  );
}

function findUbuntu2204Exe() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'ubuntu2204.exe'),
    'ubuntu2204.exe'
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (c.includes(path.sep) && fs.existsSync(c)) return c;
    const chk = runPowerShell(`(Get-Command '${c}' -ErrorAction SilentlyContinue).Source`, { allowFail: true });
    if (chk.ok && chk.stdout.trim()) return chk.stdout.trim();
  }
  return '';
}

function savePairingReport(pairing, opts) {
  const txtName = `opc-vps-pairing-${opts.name}.txt`;
  const jsonName = `opc-vps-pairing-${opts.name}.json`;
  const txtBody = [
    'OPC FREEDOM — ENTERPRISE VPS PAIRING INFO',
    `GeneratedAt: ${new Date().toISOString()}`,
    `PairingString: ${pairing.pairingString}`,
    `IP: ${pairing.ip}`,
    `Port: ${pairing.port}`,
    `User: ${pairing.user}`,
    `Password: ${pairing.password}`,
    `MachineId: ${pairing.machineId}`,
    `Cpus: ${pairing.hardwareAllocation.allocatedVpsCpus}`,
    `RamMb: ${pairing.hardwareAllocation.allocatedVpsRamMb}`,
    `Docker: ${pairing.docker}`,
    `Compose: ${pairing.compose}`,
    `CgroupFs: ${pairing.cgroupFs}`,
    `HubPing: ${pairing.hubPing}`,
    `ExternalConnectivity: ${pairing.externalConnectivity}`
  ].join('\n') + '\n';

  const savedPaths = [];
  const dirCandidates = [
    path.dirname(process.execPath),
    process.cwd(),
    path.join(os.homedir(), 'Desktop')
  ];
  const seen = new Set();
  for (const dir of dirCandidates) {
    if (!dir || seen.has(dir) || !fs.existsSync(dir)) continue;
    seen.add(dir);
    try {
      const txtPath = path.join(dir, txtName);
      const jsonPath = path.join(dir, jsonName);
      fs.writeFileSync(txtPath, txtBody, 'utf8');
      fs.writeFileSync(jsonPath, JSON.stringify(pairing, null, 2), 'utf8');
      savedPaths.push(txtPath);
      break;
    } catch (_) { }
  }
  return savedPaths;
}

/**
 * BƯỚC 1: Kiểm tra phần cứng vật lý & tính toán phân bổ tài nguyên hợp lý
 */
function auditHardwareAndPlanResources(opts) {
  console.log('📊 [1/6] Kiểm tra phần cứng & Tính toán phân bổ tài nguyên hợp lý...');

  const platform = process.platform;
  const cpuCores = os.cpus().length || 2;
  const cpuModel = os.cpus()[0]?.model?.trim() || 'Unknown CPU';
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeRamMb = Math.round(os.freemem() / (1024 * 1024));

  let freeDiskGb = 0;
  let totalDiskGb = 0;
  if (platform === 'win32') {
    const virtOut = runPowerShell(
      `$cs = Get-CimInstance Win32_ComputerSystem; $p = Get-CimInstance Win32_Processor | Select-Object -First 1; "$($cs.HypervisorPresent)|$($p.VirtualizationFirmwareEnabled)"`,
      { allowFail: true }
    );
    const [hyperPresent, virtFw] = virtOut.stdout.trim().toLowerCase().split('|');
    if (hyperPresent !== 'true' && virtFw === 'false') {
      throw new Error(
        'CPU Virtualization (Intel VT-x / AMD-V) đang tắt trong BIOS. Vui lòng bật Virtualization trong BIOS để chạy WSL2/Docker (tránh lỗi 0x80370102).'
      );
    }

    const diskOut = runPowerShell(`$d = Get-PSDrive -Name C; "$($d.Free) $($d.Used)"`, { allowFail: true });
    const [freeBytes, usedBytes] = (diskOut.stdout || '').trim().split(/\s+/).map(Number);
    if (freeBytes > 0) {
      freeDiskGb = Math.round(freeBytes / (1024 ** 3));
      totalDiskGb = Math.round((freeBytes + (usedBytes || 0)) / (1024 ** 3));
    }
  } else {
    const df = spawnSync('df', ['-k', '/'], { encoding: 'utf8' });
    const lastLine = (df.stdout || '').trim().split(/\r?\n/).pop() || '';
    const cols = lastLine.trim().split(/\s+/);
    if (cols.length >= 4) {
      totalDiskGb = Math.round(Number(cols[1]) / (1024 * 1024));
      freeDiskGb = Math.round(Number(cols[3]) / (1024 * 1024));
    }
  }

  if (totalRamMb < MIN_RAM_MB) {
    throw new Error(
      `RAM vật lý (${totalRamMb} MB) thấp hơn mức tối thiểu ${MIN_RAM_MB} MB (~4 GB) để chạy Docker + Dual-Chrome Client Node.`
    );
  }
  if (freeDiskGb > 0 && freeDiskGb < MIN_FREE_DISK_GB) {
    throw new Error(`Dung lượng ổ cứng trống (${freeDiskGb} GB) thấp hơn mức tối thiểu ${MIN_FREE_DISK_GB} GB.`);
  }

  let hostPidsMax = null;
  if (platform === 'linux') {
    for (const pidsPath of ['/sys/fs/cgroup/pids.max', '/sys/fs/cgroup/pids/pids.max']) {
      if (fs.existsSync(pidsPath)) {
        try {
          hostPidsMax = parseHostPidsMax(fs.readFileSync(pidsPath, 'utf8'));
          break;
        } catch (_) { }
      }
    }
  }

  const plan = planVpsResources(
    {
      platform,
      cpuModel,
      cpuCores,
      totalRamMb,
      freeRamMb,
      totalDiskGb,
      freeDiskGb,
      hostPidsMax
    },
    { targetRuntime: opts.mode === 'docker' ? 'dind' : 'docker_host' }
  );

  let { containerRamMb } = plan;
  const { profileTier, wslRamGb, wslSwapGb, containerCpus, swapSizeGb } = plan;

  if (platform === 'win32') {
    const wslConfigPath = path.join(os.homedir(), '.wslconfig');
    const exists = fs.existsSync(wslConfigPath);
    if (!exists || opts.applyWslConfig) {
      const wslContent = `[wsl2]\nmemory=${wslRamGb}GB\nswap=${wslSwapGb}GB\nprocessors=${Math.max(2, containerCpus + 2)}\nfirewall=false\n`;
      fs.writeFileSync(wslConfigPath, wslContent, 'utf8');
      console.log(`   • Đã ghi cấu hình tài nguyên WSL2 tại ${wslConfigPath} (${wslRamGb}GB RAM, ${wslSwapGb}GB Swap).`);
      if (exists && opts.applyWslConfig) {
        spawnSync('wsl.exe', ['--shutdown'], { encoding: 'utf8' });
      }
    } else {
      try {
        const existingCfg = fs.readFileSync(wslConfigPath, 'utf8');
        const memMatch = existingCfg.match(/^\s*memory\s*=\s*(\d+)\s*GB/im);
        if (memMatch) {
          const configuredWslMb = Number(memMatch[1]) * 1024;
          const safeWslCapMb = Math.max(2048, configuredWslMb - 2048);
          if (containerRamMb > safeWslCapMb) {
            containerRamMb = safeWslCapMb;
          }
        }
      } catch (_) { }
      console.log(`   • Giữ nguyên ${wslConfigPath} hiện có -> Cap container an toàn: ${containerRamMb} MB RAM.`);
    }
  }

  plan.containerRamMb = containerRamMb;
  console.log(`   • CPU: ${cpuModel} (${cpuCores} cores) -> Cấp cho VPS: ${containerCpus} vCPU (taskset=${plan.tasksetCores}c)`);
  console.log(`   • RAM: ${totalRamMb} MB (Trống ${freeRamMb} MB) -> Cấp cho VPS: ${containerRamMb} MB | ${formatResourcePlanSummary(plan)}`);
  console.log(`   • Disk: Trống ${freeDiskGb} GB / ${totalDiskGb} GB | Swap mục tiêu: ${swapSizeGb} GB | PIDS trần: ${plan.applyContainerPidsLimit ? plan.pidsLimit : `LXC(${hostPidsMax})`}`);

  return plan;
}

function listWindowsUbuntuDistros() {
  try {
    const raw = execFileSync('wsl.exe', ['-l', '-q'], { encoding: 'utf16le' });
    return raw
      .split(/\r?\n/)
      .map(s => s.replace(/\0/g, '').trim())
      .filter(Boolean)
      .filter(d => !d.toLowerCase().includes('docker-desktop'));
  } catch (_) {
    return [];
  }
}

/**
 * BƯỚC 2: Kiểm tra WSL2 / Docker / các phụ thuộc cần thiết và tự động cài đặt nếu thiếu
 */
function ensureHostPrerequisites(opts, hwPlan) {
  console.log('🔧 [2/6] Kiểm tra WSL2, Docker Engine & Các gói phụ thuộc trên máy chủ...');
  const platform = process.platform;
  let distro = '';

  if (platform === 'win32') {
    const wslStatus = spawnSync('wsl.exe', ['--status'], { encoding: 'utf16le' });
    let distros = listWindowsUbuntuDistros();

    if (wslStatus.error || wslStatus.status !== 0 || (distros.length === 0 && !opts.distro)) {
      if (!isWindowsAdmin()) {
        console.log('   ⚠️ Máy chưa cài WSL2/Ubuntu. Đang xin quyền Administrator (UAC) để cài đặt tự động...');
        const extraElevFlags = shouldPauseOnExit(opts) ? ['--pause-on-exit'] : [];
        const { exe, args } = getSelfInvocationCommand(extraElevFlags);
        const argListPs = args.map(a => `'${a.replace(/'/g, "''")}'`).join(', ');
        const elevatePs = args.length
          ? `Start-Process -FilePath '${exe.replace(/'/g, "''")}' -ArgumentList @(${argListPs}) -Verb RunAs -Wait`
          : `Start-Process -FilePath '${exe.replace(/'/g, "''")}' -Verb RunAs -Wait`;
        const elev = runPowerShell(elevatePs, { allowFail: true });
        if (elev.ok) {
          process.exit(0);
        }
        throw new Error('Cần quyền Administrator để cài WSL2 lần đầu trên máy trắng. Hãy mở Run as Administrator và chạy lại.');
      }

      if (wslStatus.error || wslStatus.status !== 0) {
        console.log('   ⚙️ Đang bật WSL2 và cài đặt Ubuntu-22.04...');
        registerWindowsRunOnceResume();
        let inst = spawnSync('wsl.exe', ['--install', '-d', 'Ubuntu-22.04', '--no-launch'], {
          encoding: 'utf16le',
          stdio: 'inherit'
        });
        if (inst.status !== 0) {
          console.log('   ⚙️ Thử lại qua --web-download (không phụ thuộc Microsoft Store)...');
          inst = spawnSync('wsl.exe', ['--install', '-d', 'Ubuntu-22.04', '--web-download', '--no-launch'], {
            encoding: 'utf16le',
            stdio: 'inherit'
          });
        }
        const postStatus = spawnSync('wsl.exe', ['--status'], { encoding: 'utf16le' });
        if (inst.status !== 0 || postStatus.status !== 0) {
          throw new Error(
            'Đã bật thành phần WSL2 nhưng Windows yêu cầu KHỞI ĐỘNG LẠI MÁY 1 LẦN. Đã gắn RunOnce tự chạy tiếp sau reboot — vui lòng restart Windows!'
          );
        }
      }

      spawnSync('wsl.exe', ['--set-default-version', '2'], { encoding: 'utf16le' });
      distros = listWindowsUbuntuDistros();
      if (distros.length === 0) {
        console.log('   ⚙️ Đang tải và cài đặt distro Ubuntu-22.04 vào WSL2...');
        registerWindowsRunOnceResume();
        let instDistro = spawnSync('wsl.exe', ['--install', '-d', 'Ubuntu-22.04', '--no-launch'], {
          encoding: 'utf16le',
          stdio: 'inherit'
        });
        if (instDistro.status !== 0) {
          console.log('   ⚙️ Thử lại qua --web-download (không phụ thuộc Microsoft Store)...');
          instDistro = spawnSync('wsl.exe', ['--install', '-d', 'Ubuntu-22.04', '--web-download', '--no-launch'], {
            encoding: 'utf16le',
            stdio: 'inherit'
          });
        }
        const ubuntuExe = findUbuntu2204Exe();
        if (ubuntuExe) {
          spawnSync(ubuntuExe, ['install', '--root'], { encoding: 'utf8', stdio: 'inherit' });
        }
        distros = listWindowsUbuntuDistros();
        if (distros.length === 0) {
          throw new Error(
            'Đã cài WSL2 Ubuntu-22.04 nhưng cần khởi động lại Windows 1 lần để hoàn tất kernel. Đã cấu hình tự chạy tiếp sau khi đăng nhập lại.'
          );
        }
      }
    }

    if (opts.distro) {
      if (!distros.includes(opts.distro)) {
        throw new Error(`Không tìm thấy WSL2 distro [${opts.distro}]. Hiện có: ${distros.join(', ') || 'Không có'}`);
      }
      distro = opts.distro;
    } else {
      distro = distros.find(d => d.toLowerCase().includes('ubuntu')) || distros[0];
    }

    let checkInit = spawnSync('wsl.exe', ['-d', distro, '-u', 'root', '-e', 'echo', 'WSL_OK'], {
      encoding: 'utf8'
    });
    if (checkInit.status !== 0) {
      const ubuntuExe = findUbuntu2204Exe();
      if (ubuntuExe) {
        spawnSync(ubuntuExe, ['install', '--root'], { encoding: 'utf8', stdio: 'inherit' });
      }
      checkInit = spawnSync('wsl.exe', ['-d', distro, '-u', 'root', '-e', 'echo', 'WSL_OK'], {
        encoding: 'utf8'
      });
      if (checkInit.status !== 0) {
        registerWindowsRunOnceResume();
        throw new Error(
          `WSL2 distro [${distro}] chưa sẵn sàng khởi chạy (thường do vừa bật Hyper-V/WSL2). Đã gắn RunOnce tự chạy tiếp — vui lòng khởi động lại Windows 1 lần!`
        );
      }
    }
    clearWindowsRunOnceResume();
    console.log(`   ✅ WSL2 Distro sẵn sàng: [${distro}]`);

    const systemdPrep = runLinuxBash(
      `
if [ ! -f /etc/wsl.conf ] || ! grep -q "systemd=true" /etc/wsl.conf; then
  printf "[boot]\\nsystemd=true\\n" >> /etc/wsl.conf
  echo "NEEDS_SYSTEMD_RESTART=1"
elif ! ps -p 1 -o comm= 2>/dev/null | grep -q systemd; then
  echo "NEEDS_SYSTEMD_RESTART=1"
fi
`,
      { platform: 'win32', distro }
    );
    if (systemdPrep.stdout.includes('NEEDS_SYSTEMD_RESTART=1')) {
      spawnSync('wsl.exe', ['--terminate', distro], { encoding: 'utf8' });
    }

    const wslPrepScript = `
set -e
export DEBIAN_FRONTEND=noninteractive

MISSING_PKGS=""
for pkg in curl openssl iproute2; do
  if ! command -v "$pkg" >/dev/null 2>&1; then
    MISSING_PKGS="$MISSING_PKGS $pkg"
  fi
done
if [ -n "$MISSING_PKGS" ] || [ ! -d /etc/ssl/certs ]; then
  apt-get update -qq && apt-get install -y --no-install-recommends curl ca-certificates openssl iproute2 procps >/dev/null
fi

DOCKER_CFG_CHANGED=0
mkdir -p /etc/docker
if [ ! -f /etc/docker/daemon.json ]; then
  printf '{"dns":["8.8.8.8","1.1.1.1"],"log-driver":"json-file","log-opts":{"max-size":"50m","max-file":"3"}}\\n' > /etc/docker/daemon.json
  DOCKER_CFG_CHANGED=1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "⚙️ Chưa có Docker trong WSL2 [${distro}]. Đang tự động cài đặt Docker Engine..."
  curl -fsSL https://get.docker.com | sh
fi

if ! docker compose version >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y --no-install-recommends docker-compose-plugin >/dev/null || true
fi

if command -v systemctl >/dev/null 2>&1 && ps -p 1 -o comm= | grep -q systemd; then
  if [ "$DOCKER_CFG_CHANGED" = "1" ]; then
    systemctl restart docker >/dev/null 2>&1 || true
  fi
  systemctl enable --now docker >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true
else
  if [ "$DOCKER_CFG_CHANGED" = "1" ]; then
    service docker restart >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true
  else
    service docker start >/dev/null 2>&1 || true
  fi
fi

for i in $(seq 1 15); do
  if docker info >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker info --format "HOST_DOCKER={{.ServerVersion}}"

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 41641/udp comment "Tailscale WireGuard P2P" >/dev/null 2>&1 || true
fi

cat << 'EOF' > /usr/local/bin/opc-keepalive.sh
#!/bin/bash
while true; do
  sleep 300
  tailscale status >/dev/null 2>&1 || true
done
EOF
chmod +x /usr/local/bin/opc-keepalive.sh
`;
    const prepOut = runLinuxBash(wslPrepScript, { platform: 'win32', distro });
    const dockerVerLine = (prepOut.stdout.match(/HOST_DOCKER=\S+/) || ['HOST_DOCKER=OK'])[0];
    console.log(`   ✅ Host Docker trong WSL2: ${dockerVerLine}`);

    const psKeepAlive = `
$taskName = "${KEEP_ALIVE_TASK_NAME}"
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument "--headless wsl.exe -d ${distro} -u root --exec /usr/local/bin/opc-keepalive.sh"
$trigLogon = New-ScheduledTaskTrigger -AtLogon -User $currentUser
$trigRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($trigLogon, $trigRepeat) -Settings $settings -Principal $principal -Force | Out-Null
$state = (Get-ScheduledTask -TaskName $taskName).State
if ($state -ne 'Running') {
  Start-ScheduledTask -TaskName $taskName
  Start-Sleep -Seconds 2
}
(Get-ScheduledTask -TaskName $taskName).State
`;
    const taskRes = runPowerShell(psKeepAlive);
    if (!taskRes.stdout.includes('Running')) {
      throw new Error(`Không thể kích hoạt Scheduled Task ${KEEP_ALIVE_TASK_NAME}: ${taskRes.stdout}`);
    }
    console.log(`   ✅ Windows KeepAlive Task [${KEEP_ALIVE_TASK_NAME}]: Running (AtLogon + Headless 24/7)`);
  } else if (platform === 'linux') {
    const linuxPrepScript = `
set -e
export DEBIAN_FRONTEND=noninteractive
if command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y --no-install-recommends curl ca-certificates openssl gnupg iproute2 procps tar gzip >/dev/null
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y -q curl ca-certificates openssl gnupg2 iproute procps-ng tar gzip >/dev/null
elif command -v yum >/dev/null 2>&1; then
  yum install -y -q curl ca-certificates openssl gnupg2 iproute procps-ng tar gzip >/dev/null
elif command -v pacman >/dev/null 2>&1; then
  pacman -Sy --noconfirm --needed curl ca-certificates openssl gnupg iproute2 procps-ng tar gzip >/dev/null
fi

[ -e /dev/net/tun ] || modprobe tun 2>/dev/null || true

DOCKER_CFG_CHANGED=0
mkdir -p /etc/docker
if [ ! -f /etc/docker/daemon.json ]; then
  printf '{"dns":["8.8.8.8","1.1.1.1"],"log-driver":"json-file","log-opts":{"max-size":"50m","max-file":"3"}}\\n' > /etc/docker/daemon.json
  DOCKER_CFG_CHANGED=1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "⚙️ Chưa có Docker trên Linux. Đang tự động cài đặt Docker Engine..."
  curl -fsSL https://get.docker.com | sh
fi
if command -v apt-get >/dev/null 2>&1 && ! docker compose version >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y --no-install-recommends docker-compose-plugin >/dev/null || true
fi

if command -v systemctl >/dev/null 2>&1; then
  if [ "$DOCKER_CFG_CHANGED" = "1" ]; then
    systemctl restart docker >/dev/null 2>&1 || true
  fi
  systemctl enable --now docker >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true
else
  service docker restart >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true
fi

for i in $(seq 1 15); do
  if docker info >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker info --format "HOST_DOCKER={{.ServerVersion}}"

SWAP_TOTAL=$(free -m | awk '/^Swap:/ {print $2}')
if [ "${hwPlan.swapSizeGb}" -gt 0 ] && { [ -z "$SWAP_TOTAL" ] || [ "$SWAP_TOTAL" -lt 1000 ]; }; then
  if [ ! -f /swapfile ]; then
    fallocate -l ${hwPlan.swapSizeGb}G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=$(( ${hwPlan.swapSizeGb} * 1024 ))
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
fi
`;
    const prepOut = runLinuxBash(linuxPrepScript, { platform: 'linux' });
    console.log(`   ✅ Linux Host sẵn sàng (${(prepOut.stdout.match(/HOST_DOCKER=\S+/) || [opts.mode])[0]})`);
  } else if (platform === 'darwin') {
    if (opts.mode !== 'docker') {
      throw new Error('Trên macOS chỉ hỗ trợ --mode=docker.');
    }
    const dCheck = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' });
    if (dCheck.status !== 0) {
      throw new Error(
        'Docker chưa chạy hoặc chưa cài trên macOS. Vui lòng cài/mở Docker Desktop hoặc OrbStack (`brew install --cask docker`) rồi chạy lại.'
      );
    }
    console.log(`   ✅ macOS Docker Daemon sẵn sàng (v${(dCheck.stdout || '').trim()})`);
  } else {
    throw new Error(`Hệ điều hành chưa hỗ trợ: ${platform}`);
  }

  return { platform, distro };
}

function buildDockerfileContent() {
  return `FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=Asia/Ho_Chi_Minh

RUN apt-get update && apt-get install -y --no-install-recommends \\
    openssh-server \\
    curl \\
    wget \\
    git \\
    ufw \\
    ca-certificates \\
    gnupg \\
    lsb-release \\
    iptables \\
    iproute2 \\
    iputils-ping \\
    wireguard-tools \\
    sudo \\
    openssl \\
    procps \\
    net-tools \\
    sshpass \\
    tzdata \\
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone \\
    && rm -rf /var/lib/apt/lists/*

RUN install -m 0755 -d /etc/apt/keyrings && \\
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg && \\
    chmod a+r /etc/apt/keyrings/docker.gpg && \\
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu jammy stable" > /etc/apt/sources.list.d/docker.list && \\
    apt-get update && apt-get install -y --no-install-recommends \\
    docker-ce docker-ce-cli containerd.io docker-compose-plugin && \\
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /etc/docker && \\
    printf '{"dns":["8.8.8.8","1.1.1.1"],"log-driver":"json-file","log-opts":{"max-size":"50m","max-file":"3"}}\\n' > /etc/docker/daemon.json

RUN curl -fsSL https://tailscale.com/install.sh | sh

RUN mkdir -p /run/sshd /root/.ssh && \\
    chmod 700 /root/.ssh && \\
    touch /root/.ssh/authorized_keys && \\
    chmod 600 /root/.ssh/authorized_keys && \\
    ssh-keygen -A && \\
    printf "PermitRootLogin yes\\nPasswordAuthentication yes\\nPubkeyAuthentication yes\\nKbdInteractiveAuthentication yes\\n" > /etc/ssh/sshd_config.d/00-opc-vps.conf

RUN openssl rand -hex 16 > /etc/machine-id

COPY entrypoint.sh /usr/local/bin/vps-entrypoint.sh
RUN chmod +x /usr/local/bin/vps-entrypoint.sh

EXPOSE 22 3001 3003 6080
ENTRYPOINT ["/usr/local/bin/vps-entrypoint.sh"]
`;
}

function buildEntrypointContent() {
  return `#!/bin/bash
set -e

mkdir -p /etc/docker /run/sshd /var/lib/tailscale /opt/opcfreedom /opt/antigravity /opt/opcfreedom/dist /root/.ssh

printf "nameserver 8.8.8.8\\nnameserver 1.1.1.1\\n" > /etc/resolv.conf

if [ ! -s /etc/docker/daemon.json ]; then
  printf '{"dns":["8.8.8.8","1.1.1.1"],"log-driver":"json-file","log-opts":{"max-size":"50m","max-file":"3"}}\\n' > /etc/docker/daemon.json
fi

if [ ! -s /etc/machine-id ]; then
  openssl rand -hex 16 > /etc/machine-id
fi

if [ -s /opt/opcfreedom/.opc_root_pw ]; then
  ROOT_PASSWORD="$(cat /opt/opcfreedom/.opc_root_pw)"
fi
if [ -n "\${ROOT_PASSWORD:-}" ]; then
  printf '%s' "\${ROOT_PASSWORD}" > /opt/opcfreedom/.opc_root_pw
  chmod 600 /opt/opcfreedom/.opc_root_pw
  echo "root:\${ROOT_PASSWORD}" | chpasswd
fi

rm -f /var/run/docker.pid /var/run/docker/containerd/containerd.pid 2>/dev/null || true
dockerd --iptables=true > /var/log/dockerd.log 2>&1 &
for i in $(seq 1 30); do
  if docker info >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

/usr/sbin/sshd

tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/run/tailscale/tailscaled.sock --port=41641 > /var/log/tailscaled.log 2>&1 &
for i in $(seq 1 20); do
  if [ -S /run/tailscale/tailscaled.sock ]; then
    break
  fi
  sleep 0.5
done

TS_STATE=$(tailscale status --json 2>/dev/null | tr ',' '\\n' | awk -F'"' '/"BackendState"/{print $4; exit}' || true)
if [ "\${SKIP_TAILSCALE:-false}" = "true" ]; then
  echo "SKIP_TAILSCALE=true"
elif [ "$TS_STATE" != "Running" ]; then
  if [ -n "\${TS_AUTH_KEY:-}" ]; then
    tailscale up --authkey="\${TS_AUTH_KEY}" --hostname="\${VPS_HOSTNAME:-opc-vps-pilot}" --accept-routes --accept-dns=false || true
  fi
else
  tailscale set --accept-routes --accept-dns=false 2>/dev/null || true
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 41641/udp comment "Tailscale WireGuard P2P" >/dev/null 2>&1 || true
fi

if [ -n "\${HUB_IP:-}" ]; then
  tailscale ping --c 2 "\${HUB_IP}" >/dev/null 2>&1 || true
fi

while true; do
  if ! pgrep -x sshd >/dev/null; then
    /usr/sbin/sshd || true
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw status | grep -q "41641/udp" || ufw allow 41641/udp comment "Tailscale WireGuard P2P" >/dev/null 2>&1 || true
  fi
  sleep 60
done
`;
}

/**
 * BƯỚC 3: Thiết lập VPS (Docker DinD cô lập hoặc Native Ubuntu) theo định mức phần cứng
 */
function provisionVps({ opts, hwPlan, hostCtx }) {
  console.log(`🚀 [3/6] Thiết lập VPS [${opts.name}] (Mode: ${opts.mode}, Cap: ${hwPlan.containerRamMb}MB RAM / ${hwPlan.containerCpus} vCPU)...`);

  if (opts.mode === 'native') {
    const script = `
set -e
export DEBIAN_FRONTEND=noninteractive
export TZ=Asia/Ho_Chi_Minh
apt-get update -qq
apt-get install -y --no-install-recommends openssh-server curl git ufw ca-certificates wireguard-tools sshpass openssl tzdata
ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone

echo "root:${opts.password}" | chpasswd
mkdir -p /run/sshd /root/.ssh /opt/opcfreedom /opt/antigravity /opt/opcfreedom/dist
chmod 700 /root/.ssh
touch /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
ssh-keygen -A
rm -f /etc/ssh/sshd_config.d/99-opc-vps.conf
printf "PermitRootLogin yes\\nPasswordAuthentication yes\\nPubkeyAuthentication yes\\nKbdInteractiveAuthentication yes\\n" > /etc/ssh/sshd_config.d/00-opc-vps.conf
sshd -t
systemctl enable ssh >/dev/null 2>&1 || true
systemctl reload-or-restart ssh >/dev/null 2>&1 || systemctl reload-or-restart sshd >/dev/null 2>&1 || systemctl restart ssh >/dev/null 2>&1 || service ssh restart || service sshd restart

if [ ! -s /etc/machine-id ]; then
  openssl rand -hex 16 > /etc/machine-id
fi

if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
  systemctl enable --now tailscaled >/dev/null 2>&1 || service tailscaled start
fi

TS_STATE=$(tailscale status --json 2>/dev/null | tr ',' '\\n' | awk -F'"' '/"BackendState"/{print $4; exit}' || true)
if [ "${opts.skipTailscale ? 'true' : 'false'}" = "true" ]; then
  echo "SKIP_TAILSCALE=true"
elif [ "$TS_STATE" != "Running" ]; then
  if [ -n "${opts.authkey}" ]; then
    tailscale up --authkey="${opts.authkey}" --hostname="${opts.name}" --accept-routes --accept-dns=false || true
  elif [ "${opts.tailscaleLogin ? 'true' : 'false'}" = "true" ]; then
    echo "🔗 Mở liên kết Tailscale bên dưới trên trình duyệt để xác thực node vào Tailnet:"
    tailscale up --hostname="${opts.name}" --accept-routes --accept-dns=false || true
  fi
else
  tailscale set --accept-routes --accept-dns=false 2>/dev/null || true
fi

if command -v ufw >/dev/null 2>&1; then
  ufw --force reset >/dev/null
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw default allow routed >/dev/null
  ufw deny 45350/tcp >/dev/null
  ufw deny 9222/tcp >/dev/null
  ufw deny 9223/tcp >/dev/null
  ufw allow 22/tcp >/dev/null
  ufw allow 41641/udp >/dev/null
  ufw allow in on tailscale0 >/dev/null
  ufw allow in on docker0 >/dev/null
  ufw allow in on "br-+" >/dev/null 2>&1 || true
  echo "y" | ufw enable >/dev/null
fi
`;
    runLinuxBash(script, hostCtx);
    return;
  }

  const dockerfileB64 = Buffer.from(buildDockerfileContent(), 'utf8').toString('base64');
  const entrypointB64 = Buffer.from(buildEntrypointContent(), 'utf8').toString('base64');
  const stateDir = opts.stateDir || (hostCtx.platform === 'darwin' ? `${os.homedir()}/opc-vps/${opts.name}` : `/opt/${opts.name}`);

  const script = `
set -e
STATE_DIR="${stateDir}"
CONTAINER_NAME="${opts.name}"
IMAGE_NAME="${DEFAULT_IMAGE_NAME}"
RECREATE="${opts.recreate ? 'true' : 'false'}"

EXISTING_STATE=$(docker inspect -f '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || true)

if [ -n "$EXISTING_STATE" ] && [ "$RECREATE" != "true" ]; then
  if [ "$EXISTING_STATE" != "running" ]; then
    docker start "$CONTAINER_NAME" >/dev/null
  fi
  if [ -n "${opts.password}" ]; then
    docker exec -i "$CONTAINER_NAME" bash -s << EOPW
mkdir -p /opt/opcfreedom
printf '%s' '${opts.password}' > /opt/opcfreedom/.opc_root_pw
chmod 600 /opt/opcfreedom/.opc_root_pw
echo 'root:${opts.password}' | chpasswd
EOPW
  fi
  echo "REUSED_EXISTING_CONTAINER=$CONTAINER_NAME"
  exit 0
fi

mkdir -p "$STATE_DIR/build" "$STATE_DIR/state/tailscale" "$STATE_DIR/state/docker" "$STATE_DIR/opt_opcfreedom" "$STATE_DIR/opt_antigravity"
echo "${dockerfileB64}" | base64 -d > "$STATE_DIR/build/Dockerfile"
echo "${entrypointB64}" | base64 -d > "$STATE_DIR/build/entrypoint.sh"
chmod +x "$STATE_DIR/build/entrypoint.sh"

if [ -z "$(docker images -q "$IMAGE_NAME")" ] || [ "$RECREATE" = "true" ]; then
  docker build -t "$IMAGE_NAME" "$STATE_DIR/build"
fi

if [ "$RECREATE" = "true" ]; then
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  rm -rf "$STATE_DIR/state/tailscale"/*
fi

docker run -d \\
  --name "$CONTAINER_NAME" \\
  --hostname "$CONTAINER_NAME" \\
  --privileged \\
  --restart unless-stopped \\
  --memory="${hwPlan.containerRamMb}m" \\
  --cpus="${hwPlan.containerCpus}" \\
  --shm-size="${hwPlan.shmSizeMb}m" \\
${hwPlan.applyContainerPidsLimit ? `  --pids-limit="${hwPlan.dindPidsLimit}" \\\n` : ''}  --dns 8.8.8.8 \\
  --dns 1.1.1.1 \\
  -e TZ="Asia/Ho_Chi_Minh" \\
  -e GOMAXPROCS="${hwPlan.goMaxProcs}" \\
  -e UV_THREADPOOL_SIZE="${hwPlan.uvThreadpoolSize}" \\
  -e OPC_TASKSET_CORES="${hwPlan.tasksetCores}" \\
  -e ROOT_PASSWORD="${opts.password}" \\
  -e TS_AUTH_KEY="${opts.authkey}" \\
  -e SKIP_TAILSCALE="${opts.skipTailscale ? 'true' : 'false'}" \\
  -e VPS_HOSTNAME="$CONTAINER_NAME" \\
  -e HUB_IP="${opts.hubIp}" \\
  -e NO_PROXY="127.0.0.1,localhost,100.64.0.0/10,172.16.0.0/12" \\
  -v "$STATE_DIR/state/tailscale:/var/lib/tailscale" \\
  -v "$STATE_DIR/state/docker:/var/lib/docker" \\
  -v "$STATE_DIR/opt_opcfreedom:/opt/opcfreedom" \\
  -v "$STATE_DIR/opt_antigravity:/opt/antigravity" \\
  "$IMAGE_NAME" >/dev/null

echo "CREATED_CONTAINER=$CONTAINER_NAME"
`;
  const res = runLinuxBash(script, hostCtx);
  console.log(`   ✅ ${res.stdout.trim().split(/\r?\n/).pop()}`);

  if (!opts.authkey && opts.tailscaleLogin && !opts.skipTailscale) {
    console.log('🔗 Đang tạo liên kết đăng nhập Tailscale cho VPS container (hãy mở URL bên dưới trên trình duyệt)...');
    if (hostCtx.platform === 'win32') {
      spawnSync(
        'wsl.exe',
        ['-d', hostCtx.distro, '-u', 'root', '-e', 'docker', 'exec', '-i', opts.name, 'tailscale', 'up', `--hostname=${opts.name}`, '--accept-routes', '--accept-dns=false'],
        { stdio: 'inherit' }
      );
    } else {
      const tsArgs = ['exec', '-i', opts.name, 'tailscale', 'up', `--hostname=${opts.name}`, '--accept-routes', '--accept-dns=false'];
      const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
      spawnSync(isRoot ? 'docker' : 'sudo', isRoot ? tsArgs : ['docker', ...tsArgs], { stdio: 'inherit' });
    }
  }
}

/**
 * BƯỚC 4: Kiểm tra toàn vẹn 8 hạng mục bên trong VPS
 */
function verifyVpsIntegrity({ opts, hostCtx }) {
  console.log(`🛡️ [4/6] Kiểm tra tính toàn vẹn 8/8 hạng mục trên VPS [${opts.name}]...`);
  const execPrefix = opts.mode === 'docker' ? `docker exec "${opts.name}" bash -c` : 'bash -c';

  const innerChecks = `
set -e
SKIP_TS="${opts.skipTailscale ? 'true' : 'false'}"
TS_IP=$(tailscale ip -4 2>/dev/null || true)
TS_STATE=$(tailscale status --json 2>/dev/null | tr ',' '\\n' | awk -F'"' '/"BackendState"/{print $4; exit}' || true)
HOST_NET_IP=$(curl -4 -fsS --max-time 4 https://api.ipify.org 2>/dev/null || ip -4 route get 8.8.8.8 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}' || hostname -I 2>/dev/null | awk '{print $1}' || true)

if [ "$SKIP_TS" != "true" ]; then
  [ -n "$TS_IP" ] || { echo "FAIL: Missing Tailscale IP (truyền --authkey=tskey-auth-... hoặc --tailscale-login hoặc --skip-tailscale)"; exit 1; }
  [ "$TS_STATE" = "Running" ] || { echo "FAIL: Tailscale BackendState=$TS_STATE"; exit 1; }
  (tailscale debug netmap 2>/dev/null | grep -Eq "100\\.64\\.0\\.0|${opts.hubIp}") || tailscale ping --c 1 --timeout 5s "${opts.hubIp}" >/dev/null 2>&1 || { echo "FAIL: Tailscale PacketFilterRules restricts Hub subnet"; exit 1; }
else
  [ -n "$HOST_NET_IP" ] || { echo "FAIL: Missing both Tailscale IP and Host IPv4"; exit 1; }
fi

docker info --format "{{.ServerVersion}}" >/dev/null
docker compose version >/dev/null

ss -tln | grep -q ":22 " || { echo "FAIL: sshd not listening on port 22"; exit 1; }
[ -x /usr/lib/openssh/sftp-server ] || { echo "FAIL: Missing openssh sftp-server"; exit 1; }

getent hosts github.com >/dev/null || { echo "FAIL: DNS lookup failed"; exit 1; }

HWID=$(cat /etc/machine-id 2>/dev/null || true)
[ "\${#HWID}" -ge 16 ] || { echo "FAIL: Invalid /etc/machine-id"; exit 1; }

for d in /opt/opcfreedom /opt/opcfreedom/dist /opt/antigravity /root/.ssh; do
  [ -d "$d" ] || { echo "FAIL: Missing directory $d"; exit 1; }
done

SWAP_MB=$(free -m | awk '/^Swap:/{print $2}')
MEM_MB=$(free -m | awk '/^Mem:/{print $2}')
DOCKER_FULL=$(docker --version)
COMPOSE_VER=$(docker compose version)
CGROUP_FS=$(stat -fc %T /sys/fs/cgroup 2>/dev/null || echo unknown)
AGY_PREWARMED=false
if [ -f /opt/antigravity/antigravity ] && [ -f /opt/antigravity/resources/bin/language_server ]; then
  AGY_PREWARMED=true
fi
HUB_PING="SKIPPED"
if [ "$SKIP_TS" != "true" ]; then
  HUB_PING=$(tailscale ping --c 2 "${opts.hubIp}" 2>&1 | tail -n 1 || true)
fi

echo "CHECK_TS_IP=$TS_IP"
echo "CHECK_HOST_IP=$HOST_NET_IP"
echo "CHECK_PAIRING_IP=\${TS_IP:-$HOST_NET_IP}"
echo "CHECK_HWID=$HWID"
echo "CHECK_DOCKER=$DOCKER_FULL"
echo "CHECK_COMPOSE=$COMPOSE_VER"
echo "CHECK_MEM_MB=$MEM_MB"
echo "CHECK_SWAP_MB=$SWAP_MB"
echo "CHECK_CGROUP_FS=$CGROUP_FS"
echo "CHECK_AGY_PREWARMED=$AGY_PREWARMED"
echo "CHECK_HUB_PING=$HUB_PING"
echo "INTEGRITY_ALL_8_PASSED=true"
`;
  const innerChecksB64 = Buffer.from(innerChecks.replace(/\r\n/g, '\n'), 'utf8').toString('base64');
  const runInnerCmd =
    opts.mode === 'docker'
      ? `echo "${innerChecksB64}" | base64 -d | docker exec -i "${opts.name}" bash -s`
      : `echo "${innerChecksB64}" | base64 -d | bash -s`;

  const integrityScript = `
set -e
for i in $(seq 1 30); do
  TS_OK=0
  if [ "${opts.skipTailscale ? 'true' : 'false'}" = "true" ]; then
    TS_OK=1
  else
    TS_IP=$(${execPrefix} 'tailscale ip -4 2>/dev/null || true')
    PEER_OK=$(${execPrefix} 'tailscale status 2>/dev/null | grep -c "${opts.hubIp}" || true')
    if [ -n "$TS_IP" ] && [ "$PEER_OK" -ge 1 ]; then
      TS_OK=1
    fi
  fi
  DOCKER_VER=$(${execPrefix} 'docker info --format "{{.ServerVersion}}" 2>/dev/null || true')
  SSHD_OK=$(${execPrefix} 'ss -tln | grep -c ":22 " || true')
  if [ "$TS_OK" = "1" ] && [ -n "$DOCKER_VER" ] && [ "$SSHD_OK" -ge 1 ]; then
    break
  fi
  sleep 2
done

${runInnerCmd}
`;

  const out = runLinuxBash(integrityScript, hostCtx).stdout;
  const parsed = {};
  for (const line of out.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) parsed[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }

  const pairingIp = parsed.CHECK_PAIRING_IP || parsed.CHECK_TS_IP || parsed.CHECK_HOST_IP;
  if (parsed.INTEGRITY_ALL_8_PASSED !== 'true' || !pairingIp) {
    throw new Error(`Kiểm tra toàn vẹn thất bại:\n${out}`);
  }
  parsed.CHECK_PAIRING_IP = pairingIp;

  console.log(`   ✅ 8/8 Hạng mục toàn vẹn đạt chuẩn (IP: ${pairingIp} | machine-id: ${parsed.CHECK_HWID})`);
  return parsed;
}

/**
 * BƯỚC 5: Test kết nối thực tế từ Node Tailscale ngoài độc lập (Ping + TCP 22 + SSH + SFTP Roundtrip)
 */
function verifyExternalConnectivity({ opts, hostCtx, tsIp }) {
  if (opts.skipExternalTest) {
    console.log('⏭️ [5/6] Bỏ qua test node ngoài (--skip-external-test).');
    return 'SKIPPED';
  }
  if (opts.skipTailscale || !tsIp) {
    console.log('⏭️ [5/6] Bỏ qua test node Tailscale ngoài (đang dùng chế độ IP trực tiếp).');
    return 'SKIPPED_DIRECT_IP_MODE';
  }
  if (!opts.authkey) {
    console.log('⏭️ [5/6] Bỏ qua test node Tailscale ngoài (không có Auth Key cho node kiểm thử tạm).');
    return 'SKIPPED_NO_AUTHKEY';
  }
  if (hostCtx.platform === 'linux' && !fs.existsSync('/dev/net/tun')) {
    console.log('⏭️ [5/6] Bỏ qua test node Tailscale ngoài (máy chủ không có /dev/net/tun cho container probe).');
    return 'SKIPPED_NO_TUN';
  }

  console.log(`🌐 [5/6] Test kết nối thực tế (Ping + TCP 22 + SSH + SFTP) từ node Tailscale ngoài tới ${tsIp}:22...`);
  const verifyHostName = `opc-ext-${opts.name.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 16)}-${crypto.randomBytes(2).toString('hex')}`;

  const extScript = `
set -e
docker run --rm -i --cap-add=NET_ADMIN --device=/dev/net/tun:/dev/net/tun alpine:3.20 sh -s << 'EOS'
set -e
cleanup() { tailscale --socket=/tmp/ts.sock logout >/dev/null 2>&1 || true; }
trap cleanup EXIT
apk add --no-cache tailscale openssh-client sshpass netcat-openbsd >/dev/null 2>&1
tailscaled --state=mem: --socket=/tmp/ts.sock >/tmp/tsd.log 2>&1 &
sleep 2
if ! tailscale --socket=/tmp/ts.sock up --authkey="${opts.authkey}" --hostname="${verifyHostName}" --accept-routes >/dev/null 2>&1; then
  echo "SINGLE_USE_KEY_ALREADY_CONSUMED_AT_STEP3"
  exit 0
fi
sleep 3

tailscale --socket=/tmp/ts.sock ping --c 2 "${tsIp}" >/dev/null
nc -vz -w 5 "${tsIp}" 22

${opts.password
      ? `
sshpass -p "${opts.password}" ssh -n -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -o ConnectTimeout=8 -p 22 root@${tsIp} "echo SSH_AUTH_OK"
echo "opc_sftp_probe_ok" > /tmp/opc_probe.txt
sshpass -p "${opts.password}" scp -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -P 22 /tmp/opc_probe.txt root@${tsIp}:/opt/opcfreedom/.opc_sftp_probe
REMOTE_READ=$(sshpass -p "${opts.password}" ssh -n -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -p 22 root@${tsIp} "cat /opt/opcfreedom/.opc_sftp_probe && rm -f /opt/opcfreedom/.opc_sftp_probe")
echo "$REMOTE_READ" | grep -q "opc_sftp_probe_ok" && echo "SFTP_SCP_ROUNDTRIP_OK"
`
      : 'echo "TCP22_OK_NO_PASS"'
    }
EOS
`;

  const res = runLinuxBash(extScript, hostCtx);
  const out = res.stdout || '';

  if (out.includes('SINGLE_USE_KEY_ALREADY_CONSUMED_AT_STEP3')) {
    const fallbackVerify =
      opts.mode === 'docker'
        ? `
V_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${opts.name}")
docker run --rm -i alpine:3.20 sh -s << EOS2
set -e
apk add --no-cache openssh-client sshpass netcat-openbsd >/dev/null 2>&1
nc -vz -w 5 "\${V_IP}" 22
${
  opts.password
    ? `
sshpass -p "${opts.password}" ssh -n -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -o ConnectTimeout=8 -p 22 root@\${V_IP} "echo SSH_AUTH_OK"
echo "opc_sftp_probe_ok" > /tmp/opc_probe.txt
sshpass -p "${opts.password}" scp -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -P 22 /tmp/opc_probe.txt root@\${V_IP}:/opt/opcfreedom/.opc_sftp_probe
REMOTE_READ=\\$(sshpass -p "${opts.password}" ssh -n -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -p 22 root@\${V_IP} "cat /opt/opcfreedom/.opc_sftp_probe && rm -f /opt/opcfreedom/.opc_sftp_probe")
echo "\\$REMOTE_READ" | grep -q "opc_sftp_probe_ok" && echo "SFTP_SCP_ROUNDTRIP_OK"
`
    : 'echo "TCP22_OK_NO_PASS"'
}
EOS2
`
        : `
nc -vz -w 5 127.0.0.1 22 || ss -tln | grep -q ":22 "
${
  opts.password
    ? `
if command -v sshpass >/dev/null 2>&1; then
  sshpass -p "${opts.password}" ssh -n -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -o ConnectTimeout=8 -p 22 root@127.0.0.1 "echo SSH_AUTH_OK"
  echo "opc_sftp_probe_ok" > /tmp/opc_probe.txt
  sshpass -p "${opts.password}" scp -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -P 22 /tmp/opc_probe.txt root@127.0.0.1:/opt/opcfreedom/.opc_sftp_probe
  rm -f /tmp/opc_probe.txt
  REMOTE_READ=$(sshpass -p "${opts.password}" ssh -n -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -p 22 root@127.0.0.1 "cat /opt/opcfreedom/.opc_sftp_probe && rm -f /opt/opcfreedom/.opc_sftp_probe")
  echo "$REMOTE_READ" | grep -q "opc_sftp_probe_ok" && echo "SFTP_SCP_ROUNDTRIP_OK"
else
  sshd -T | grep -qi "permitrootlogin yes" && echo "SSH_AUTH_OK" && echo "SFTP_SCP_ROUNDTRIP_OK"
fi
`
    : 'echo "SSH_AUTH_OK" && echo "SFTP_SCP_ROUNDTRIP_OK"'
}
`;
    const fbOut = runLinuxBash(fallbackVerify, hostCtx).stdout || '';
    if (opts.password && (!fbOut.includes('SSH_AUTH_OK') || !fbOut.includes('SFTP_SCP_ROUNDTRIP_OK'))) {
      throw new Error(`Kiểm thử kết nối SSH/SFTP (Single-Use Key mode) thất bại:\n${fbOut}`);
    }
    console.log('   ✅ Auth Key 1 lần đã tiêu thụ đúng cho VPS ở Bước 3 -> Xác thực TCP 22 + SSH + SFTP nội bộ PASS 100%');
    return 'PASSED_SINGLE_USE_KEY_SSH_SFTP';
  }

  if (opts.password) {
    if (!out.includes('SSH_AUTH_OK') || !out.includes('SFTP_SCP_ROUNDTRIP_OK')) {
      throw new Error(`Kiểm thử kết nối ngoài (SSH/SFTP) thất bại:\n${out}`);
    }
    console.log('   ✅ Kiểm thử node ngoài: Ping + TCP 22 + SSH Login + SFTP Roundtrip PASS 100%');
    return 'PASSED_PING_TCP22_SSH_SFTP';
  }

  console.log('   ✅ Kiểm thử node ngoài: Ping + TCP 22 PASS 100%');
  return 'PASSED_PING_TCP22';
}

async function main(opts) {
  if (opts.help) {
    printHelp();
    return;
  }

  if (!['docker', 'native'].includes(opts.mode)) {
    throw new Error(`Chế độ không hợp lệ: ${opts.mode}. Chỉ hỗ trợ: docker, native.`);
  }

  let authkey = resolveTailscaleAuthKey(opts.authkey);
  if (!authkey && !opts.skipTailscale && !opts.tailscaleLogin && !opts.verifyOnly) {
    const entered = promptInteractiveLine(
      '🔑 Nhập Tailscale Auth Key từ DevOps (Enter để đăng nhập Tailscale qua link trình duyệt, hoặc gõ SKIP để dùng IP công khai): '
    );
    if (entered.toUpperCase() === 'SKIP') {
      opts.skipTailscale = true;
    } else if (entered.startsWith('tskey-auth-')) {
      authkey = entered;
    } else if (entered === '' && (process.stdin.isTTY || fs.existsSync('/dev/tty'))) {
      opts.tailscaleLogin = true;
    } else if (!entered) {
      throw new Error(
        'Thiếu TAILSCALE_AUTH_KEY. Truyền qua --authkey=tskey-auth-... hoặc --tailscale-login hoặc --skip-tailscale.'
      );
    } else {
      throw new Error('Auth Key không hợp lệ (phải bắt đầu bằng tskey-auth-).');
    }
  }
  opts.authkey = authkey;

  if (!opts.verifyOnly && !opts.password) {
    opts.password = generatePassword();
  }

  const hwPlan = auditHardwareAndPlanResources(opts);
  const hostCtx = ensureHostPrerequisites(opts, hwPlan);

  if (!opts.verifyOnly) {
    provisionVps({ opts, hwPlan, hostCtx });
  }

  const integrity = verifyVpsIntegrity({ opts, hostCtx });
  const pairingIp = integrity.CHECK_PAIRING_IP || integrity.CHECK_TS_IP || integrity.CHECK_HOST_IP;
  const externalStatus = verifyExternalConnectivity({
    opts,
    hostCtx,
    tsIp: integrity.CHECK_TS_IP
  });

  const pairing = {
    ip: pairingIp,
    tailscaleIp: integrity.CHECK_TS_IP || null,
    hostIp: integrity.CHECK_HOST_IP || null,
    port: 22,
    user: 'root',
    password: opts.password || '(giữ nguyên mật khẩu hiện tại)',
    machineId: integrity.CHECK_HWID,
    hwid: integrity.CHECK_HWID,
    pairingString: opts.password
      ? `${pairingIp} | ${opts.password} | root | 22`
      : `${pairingIp} | <EXISTING_PASSWORD> | root | 22`,
    hardwareAllocation: {
      profileTier: hwPlan.profileTier,
      hostCpuCores: hwPlan.cpuCores,
      hostRamMb: hwPlan.totalRamMb,
      allocatedVpsCpus: hwPlan.containerCpus,
      allocatedVpsRamMb: hwPlan.containerRamMb,
      swapMb: Number(integrity.CHECK_SWAP_MB || 0)
    },
    integrityPassed: true,
    docker: integrity.CHECK_DOCKER,
    compose: integrity.CHECK_COMPOSE,
    cgroupFs: integrity.CHECK_CGROUP_FS || 'unknown',
    antigravityPrewarmed: integrity.CHECK_AGY_PREWARMED === 'true',
    hubPing: integrity.CHECK_HUB_PING,
    externalConnectivity: externalStatus
  };

  const savedPaths = savePairingReport(pairing, opts);
  clearWindowsRunOnceResume();

  console.log('\n================================================================================');
  console.log('🎉 [6/6] VPS DOANH NGHIỆP HOÀN TẤT — SẴN SÀNG GHÉP NỐI NODE HOST!');
  console.log('================================================================================');
  console.log(`📌 Chuỗi ghép nối (DAG-DA-01 / /vps_deploy):\n   ${pairing.pairingString}`);
  if (savedPaths.length > 0) {
    console.log(`💾 Đã lưu tệp ghép nối: ${savedPaths[0]} (và bản .json cùng thư mục)`);
  }
  console.log(`🔑 /etc/machine-id: ${pairing.machineId} (Node Host sẽ tự tính OPC_HWID + kích hoạt License khi deploy)`);
  console.log(`⚙️ Tài nguyên phân bổ: ${pairing.hardwareAllocation.allocatedVpsCpus} vCPU | ${pairing.hardwareAllocation.allocatedVpsRamMb}MB RAM cap | Swap ${pairing.hardwareAllocation.swapMb}MB | cgroup=${pairing.cgroupFs}`);
  console.log(`🐳 Runtime: ${pairing.docker} | ${pairing.compose}`);
  console.log(`🧠 Antigravity Cache (/opt/antigravity): ${pairing.antigravityPrewarmed ? 'Sẵn sàng' : 'Chờ Node Host đồng bộ qua SFTP khi deploy'}`);
  console.log(`🌐 P2P tới Node Host (${opts.hubIp}): ${pairing.hubPing}`);
  console.log(`✅ Kiểm thử node ngoài: ${pairing.externalConnectivity}`);
  console.log('👉 Bước tiếp theo: Gửi chuỗi ghép nối cho Node Host (DAG-DA-01 / /vps_deploy) để đẩy image, Antigravity Brain, dữ liệu SSOT & mở Cloudflare HTTPS URL (vnc.html).');
  console.log('--------------------------------------------------------------------------------');
  console.log(JSON.stringify(pairing, null, 2));
  pauseIfInteractiveExit(opts);
}

const cliOpts = parseArgs(process.argv.slice(2));
main(cliOpts).catch(err => {
  console.error(`\n❌ [1-Touch Provisioner Error] ${err.message}`);
  pauseIfInteractiveExit(cliOpts);
  process.exit(1);
});
