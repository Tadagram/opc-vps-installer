/**
 * ============================================================================
 * 🎛️ OPC FREEDOM — UNIFIED VPS HARDWARE & THREAD RESOURCE PLANNER (SSOT)
 * Tính toán cấu hình tài nguyên đồng bộ cho cả 2 pha:
 *   1) Pha Provisioning (scripts/provision_enterprise_vps_pilot.mjs)
 *   2) Pha SSH Deploy & Container Runtime (OpcClientDeployer + entrypoint + Bridge)
 *
 * Bất biến an toàn (chống lỗi treo tràn thread Antigravity + Google OAuth):
 *   - KHÔNG bao giờ đặt mem_limit lên cloudflared (tránh lỗi cgroupv2 threaded mode)
 *   - KHÔNG bao giờ ép pids_limit < 4096 lên container Chrome + Antigravity + Go LS
 *   - Luôn ép GOMAXPROCS, UV_THREADPOOL_SIZE, OPC_TASKSET_CORES và NODE_OPTIONS
 *     tỉ lệ theo phần cứng thực tế & trần cgroup pids.max của VPS đích.
 * ============================================================================
 */

export const MIN_SAFE_PIDS_LIMIT = 4096;

/**
 * Lệnh POSIX gọn để OpcClientDeployer probe thông số thực tế qua SSH trước khi render docker-compose.
 */
export const REMOTE_RESOURCE_PROBE_CMD =
  'CPU=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 2); ' +
  'RAM_MB=$(free -m 2>/dev/null | awk \'/^Mem:/ {print $2}\' || echo 4096); ' +
  'FREE_RAM_MB=$(free -m 2>/dev/null | awk \'/^Mem:/ {print $7}\' || echo 0); ' +
  'SWAP_MB=$(free -m 2>/dev/null | awk \'/^Swap:/ {print $2}\' || echo 0); ' +
  'DISK_KB=$(df -Pk / 2>/dev/null | awk \'NR==2 {print $2}\' || echo 41943040); ' +
  'FREE_DISK_KB=$(df -Pk / 2>/dev/null | awk \'NR==2 {print $4}\' || echo 20971520); ' +
  'PIDS_MAX=$(cat /sys/fs/cgroup/pids.max 2>/dev/null || cat /sys/fs/cgroup/pids/pids.max 2>/dev/null || echo max); ' +
  'CGROUP_TYPE=$(cat /sys/fs/cgroup/docker/cgroup.type 2>/dev/null || cat /sys/fs/cgroup/cgroup.type 2>/dev/null || echo domain); ' +
  'echo "OPC_PROBE CPU=${CPU};RAM_MB=${RAM_MB};FREE_RAM_MB=${FREE_RAM_MB};SWAP_MB=${SWAP_MB};DISK_KB=${DISK_KB};FREE_DISK_KB=${FREE_DISK_KB};PIDS_MAX=${PIDS_MAX};CGROUP_TYPE=${CGROUP_TYPE}"';

function toInt(val, fallback, min = 0) {
  if (val === undefined || val === null) return fallback;
  const trimmed = String(val).trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.floor(n));
}

function roundDownTo256(mb) {
  return Math.max(256, Math.floor(mb / 256) * 256);
}

export function parseHostPidsMax(raw) {
  const str = String(raw ?? '').trim().toLowerCase();
  if (!str || str === 'max' || str === 'unlimited') return null;
  const n = Number(str);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * Parse output của REMOTE_RESOURCE_PROBE_CMD (chịu được SSH MOTD banner lẫn lộn).
 */
export function parseRemoteResourceProbe(rawOutput = '') {
  const text = String(rawOutput || '');
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const probeLine = [...lines].reverse().find(l => l.includes('OPC_PROBE ') || /CPU=\d+;RAM_MB=\d+/.test(l)) || '';

  const kv = {};
  probeLine.replace(/^OPC_PROBE\s+/, '').split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      kv[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
  });

  const cpuCores = toInt(kv.CPU, 2, 1);
  const totalRamMb = toInt(kv.RAM_MB, 4096, 512);
  const freeRamMb = toInt(kv.FREE_RAM_MB, Math.round(totalRamMb * 0.7), 0);
  const swapMb = toInt(kv.SWAP_MB, 0, 0);
  const diskKb = toInt(kv.DISK_KB, 41943040, 1048576);
  const freeDiskKb = toInt(kv.FREE_DISK_KB, 20971520, 0);
  const hostPidsMax = parseHostPidsMax(kv.PIDS_MAX);
  const cgroupType = String(kv.CGROUP_TYPE || 'domain').trim().toLowerCase();

  return {
    matched: Boolean(probeLine),
    cpuCores,
    totalRamMb,
    freeRamMb,
    swapMb,
    totalDiskGb: Math.max(1, Math.round(diskKb / (1024 * 1024))),
    freeDiskGb: Math.max(0, Math.round(freeDiskKb / (1024 * 1024))),
    hostPidsMax,
    cgroupType
  };
}

/**
 * Lập kế hoạch cấp phát tài nguyên chuẩn hóa cho Client VPS / DinD Container.
 */
export function planVpsResources(hardware = {}, options = {}) {
  const platform = hardware.platform || 'linux';
  const cpuModel = hardware.cpuModel || 'unknown';
  const cpuCores = toInt(hardware.cpuCores, 2, 1);
  const totalRamMb = toInt(hardware.totalRamMb, 4096, 512);
  const freeRamMb = toInt(hardware.freeRamMb, Math.round(totalRamMb * 0.7), 0);
  const swapMb = toInt(hardware.swapMb, 0, 0);
  const totalDiskGb = toInt(hardware.totalDiskGb, 40, 1);
  const freeDiskGb = toInt(hardware.freeDiskGb, 20, 0);
  const hostPidsMax = parseHostPidsMax(hardware.hostPidsMax);
  const targetRuntime = options.targetRuntime === 'dind' ? 'dind' : 'docker_host';

  const tightHostPids = hostPidsMax !== null && hostPidsMax < MIN_SAFE_PIDS_LIMIT;

  let profileTier = 'COMPACT_8GB';
  let wslRamGb = 5;
  let containerRamMb = 4096;
  let dindRamMb = 4096;
  let containerCpus = Math.max(2, Math.min(4, cpuCores));
  let shmSizeMb = 2048;
  let nodeMaxOldSpaceMb = 2048;
  let goMaxProcs = 2;
  let uvThreadpoolSize = 2;
  let chromeRendererLimit = 2;
  let baseSwapGb = 4;
  let tasksetCap = 4;

  if (totalRamMb >= 28000) {
    profileTier = 'HIGH_CAPACITY';
    wslRamGb = 14;
    dindRamMb = 10240;
    containerRamMb = Math.max(12288, Math.min(20480, roundDownTo256(totalRamMb - 4096)));
    containerCpus = cpuCores <= 6 ? cpuCores : Math.max(6, Math.min(12, Math.floor(cpuCores * 0.6)));
    shmSizeMb = 3072;
    nodeMaxOldSpaceMb = 4096;
    goMaxProcs = 2;
    uvThreadpoolSize = 4;
    chromeRendererLimit = 3;
    baseSwapGb = 2;
    tasksetCap = 4;
  } else if (totalRamMb >= 14000) {
    profileTier = 'BALANCED';
    wslRamGb = 9;
    dindRamMb = 6144;
    containerRamMb = Math.max(8192, Math.min(12288, roundDownTo256(totalRamMb - 2560)));
    containerCpus = cpuCores <= 4 ? cpuCores : Math.max(4, Math.min(8, Math.floor(cpuCores * 0.6)));
    shmSizeMb = 2048;
    nodeMaxOldSpaceMb = 3072;
    goMaxProcs = 2;
    uvThreadpoolSize = 4;
    chromeRendererLimit = 2;
    baseSwapGb = 4;
    tasksetCap = 4;
  } else if (totalRamMb >= 7500) {
    profileTier = 'COMPACT_8GB';
    wslRamGb = 6;
    dindRamMb = 4096;
    containerRamMb = Math.max(4096, Math.min(6656, roundDownTo256(totalRamMb - 1664)));
    containerCpus = Math.max(2, Math.min(4, cpuCores));
    shmSizeMb = 2048;
    nodeMaxOldSpaceMb = 2048;
    goMaxProcs = 2;
    uvThreadpoolSize = 2;
    chromeRendererLimit = 2;
    baseSwapGb = 4;
    tasksetCap = 4;
  } else {
    profileTier = 'MINIMAL_4GB';
    wslRamGb = 3;
    dindRamMb = 2560;
    containerRamMb = Math.max(2560, Math.min(3584, roundDownTo256(totalRamMb - 896)));
    containerCpus = Math.max(2, Math.min(2, cpuCores));
    shmSizeMb = 1024;
    nodeMaxOldSpaceMb = 1024;
    goMaxProcs = 2;
    uvThreadpoolSize = 2;
    chromeRendererLimit = 1;
    baseSwapGb = 4;
    tasksetCap = 2;
  }

  // Nếu VPS LXC bị siết cgroup pids.max < 4096, hạ trần thread & CPU affinity nội bộ để không bao giờ chạm ngưỡng pthread_create failed
  let threadSafetyMode = cpuCores > tasksetCap ? 'MULTI_CORE_AFFINITY_BOUNDED' : 'STANDARD_BOUNDED';
  if (tightHostPids) {
    threadSafetyMode = 'STRICT_LXC_PID_CAP';
    tasksetCap = Math.min(tasksetCap, 2);
    goMaxProcs = 2;
    uvThreadpoolSize = 2;
    chromeRendererLimit = 1;
  }

  const tasksetCores = Math.max(1, Math.min(cpuCores, tasksetCap));
  const selectedRamMb = targetRuntime === 'dind' ? dindRamMb : containerRamMb;

  // Khi disk trống eo hẹp (< 14GB), tự co swap file để không gây ENOSPC làm crash Docker overlay2
  let swapSizeGb = baseSwapGb;
  if (freeDiskGb < 6) {
    swapSizeGb = 0;
  } else if (freeDiskGb < 10) {
    swapSizeGb = 1;
  } else if (freeDiskGb < 14) {
    swapSizeGb = Math.min(baseSwapGb, 2);
  }
  const wslSwapGb = Math.max(2, swapSizeGb || 2);

  const cgroupThreadedMode = String(hardware.cgroupType || '').toLowerCase() === 'threaded';
  const applyContainerResourceLimits = !cgroupThreadedMode;
  // Chỉ gán pids_limit Docker (= 4096) khi host không bị siết thấp hơn 4096 và cgroup không ở threaded mode
  const applyContainerPidsLimit = !tightHostPids && !cgroupThreadedMode;
  const pidsLimit = applyContainerPidsLimit ? MIN_SAFE_PIDS_LIMIT : null;
  const dindPidsLimit = MIN_SAFE_PIDS_LIMIT;

  return {
    platform,
    cpuModel,
    cpuCores,
    totalRamMb,
    freeRamMb,
    swapMb,
    totalDiskGb,
    freeDiskGb,
    hostPidsMax,
    tightHostPids,
    cgroupThreadedMode,
    applyContainerResourceLimits,
    profileTier,
    threadSafetyMode,
    wslRamGb,
    wslSwapGb,
    swapSizeGb,
    containerRamMb: selectedRamMb,
    dockerHostRamMb: containerRamMb,
    dindContainerRamMb: dindRamMb,
    containerCpus,
    shmSizeMb,
    tasksetCores,
    goMaxProcs,
    uvThreadpoolSize,
    chromeRendererLimit,
    nodeMaxOldSpaceMb,
    applyContainerPidsLimit,
    pidsLimit,
    dindPidsLimit,
    tunnelGoMaxProcs: 2
  };
}

export function formatResourcePlanSummary(plan) {
  if (!plan) return '';
  const pidText = plan.cgroupThreadedMode
    ? 'cgroupv2=threaded (no-domain-limits)'
    : (plan.applyContainerPidsLimit ? `pids_limit=${plan.pidsLimit}` : `host pids.max=${plan.hostPidsMax} (no-subcap)`);
  return `[${plan.profileTier}/${plan.threadSafetyMode}] RAM=${plan.containerRamMb}/${plan.totalRamMb}MB | vCPU=${plan.containerCpus}/${plan.cpuCores} | SHM=${plan.shmSizeMb}MB | Swap=${plan.swapSizeGb}GB | taskset=${plan.tasksetCores}c | GO=${plan.goMaxProcs} UV=${plan.uvThreadpoolSize} NODE=${plan.nodeMaxOldSpaceMb}MB | ${pidText}`;
}
