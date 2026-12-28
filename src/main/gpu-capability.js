/**
 * AxonDeck - 本地 LLM GPU 能力偵測（Main Process）
 * 門檻：NVIDIA 顯示卡且 VRAM ≥ 8GB 才走 GPU 推論（自動，不給選），其餘 CPU。
 * 另回報 CUDA Runtime / Vulkan 狀態（供設定頁與自動安裝）。
 */

const { execFileAsync } = require('./proc-broker')
const { detectCudaRuntime, detectVulkan } = require('./cuda-env')

/** 最低 VRAM（MiB）。8GB 卡 nvidia-smi 回報 8188～8192，留一點餘裕 */
const MIN_VRAM_MIB = 8184
/** Apple Silicon 的記憶體是 CPU、GPU 共用的：8GB 機器給 GPU 用的約 5.3GB，退回 CPU 一樣吃這塊、只會更慢 */
const MIN_MAC_MIB = 5000
/** 虛擬機的 GPU（`Apple Paravirtual device`）缺 llama.cpp 要的指令，載模型會直接當掉 */
const MAC_VIRTUAL_GPU = /Paravirtual/i

/** llama.cpp 列出的裝置：Windows 留 NVIDIA 8GB+；macOS 留 Apple Silicon 的 Metal。 */
function eligibleDevices(devices) {
  return devices.filter((d) => {
    if (process.platform === 'darwin') {
      return d.totalMiB >= MIN_MAC_MIB && d.backend === 'Metal' && !MAC_VIRTUAL_GPU.test(d.name)
    }
    if (d.totalMiB < MIN_VRAM_MIB) return false
    return /NVIDIA/i.test(d.name) || d.backend === 'CUDA'
  })
}

/**
 * @typedef {object} GpuCapability
 * @property {boolean} ok  是否允許開 GPU（NVIDIA + VRAM）
 * @property {string} name
 * @property {number} vramMiB
 * @property {string} reason
 * @property {boolean} hasNvidiaDriver
 * @property {boolean} hasCudaRuntime
 * @property {boolean} hasVulkan
 * @property {boolean} canInstallCuda  可嘗試自動安裝 CUDA
 * @property {string[]} backends  預期可用後端（cuda / vulkan）
 * @property {object} [cudaDetails]
 */

/** @type {GpuCapability | null} */
let cached = null
let cacheAt = 0
const CACHE_MS = 30_000

/**
 * 解析 nvidia-smi CSV 輸出，取最大 VRAM 那張卡
 * @param {string} stdout
 * @returns {{ name: string, vramMiB: number } | null}
 */
function parseNvidiaSmi(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  let best = null
  for (const line of lines) {
    const parts = line.split(',').map((p) => p.trim())
    if (parts.length < 2) continue
    const memStr = parts[parts.length - 1]
    const name = parts.slice(0, -1).join(', ').trim() || 'NVIDIA GPU'
    const vramMiB = Number(memStr)
    if (!Number.isFinite(vramMiB) || vramMiB <= 0) continue
    if (!best || vramMiB > best.vramMiB) best = { name, vramMiB }
  }
  return best
}

async function detectMacGpuCapability() {
  const os = require('node:os')
  let name = process.arch === 'arm64' ? 'Apple Silicon GPU' : 'macOS GPU'
  let metalSupported = process.arch === 'arm64'
  try {
    const { stdout } = await execFileAsync('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], { timeout: 6000 })
    const parsed = JSON.parse(String(stdout || '{}'))
    const first = Array.isArray(parsed.SPDisplaysDataType) ? parsed.SPDisplaysDataType[0] : null
    if (first) {
      name = String(first.sppci_model || first._name || name)
      if (first.spdisplays_mtlgpufamilysupport) metalSupported = true
    }
  } catch { /* 退回預設名稱 */ }
  // Apple Silicon 統一記憶體約 75% 可供 Metal GPU 使用（與 macOS iogpu.wired_limit_mb 預設一致）
  const virtual = MAC_VIRTUAL_GPU.test(name)
  const vramMiB = process.arch === 'arm64'
    ? Math.round((os.totalmem() * 0.75) / (1024 * 1024))
    : 0
  const ok = metalSupported && !virtual && vramMiB >= MIN_MAC_MIB
  return {
    ok,
    name: metalSupported ? `${name} (Metal)` : name,
    vramMiB,
    reason: ok ? '' : virtual ? '虛擬機的顯示卡不能加速模型' : process.arch !== 'arm64' ? 'Intel Mac 沒有 GPU 加速' : '統一記憶體不足 8GB',
    hasNvidiaDriver: false,
    hasCudaRuntime: false,
    hasVulkan: false,
    hasMetal: metalSupported,
    canInstallCuda: false,
    backends: ok ? ['metal'] : [],
    cudaDetails: { platform: 'darwin', metal: metalSupported }
  }
}

/**
 * @returns {Promise<GpuCapability>}
 */
async function detectGpuCapability() {
  const now = Date.now()
  if (cached && now - cacheAt < CACHE_MS) return cached

  if (process.platform === 'darwin') {
    cached = await detectMacGpuCapability()
    cacheAt = now
    return cached
  }

  const cuda = detectCudaRuntime()
  const hasVulkan = detectVulkan()

  /** @type {GpuCapability} */
  let result = {
    ok: false,
    name: '',
    vramMiB: 0,
    reason: '',
    hasNvidiaDriver: cuda.hasNvidiaDriver,
    hasCudaRuntime: cuda.hasCudaRuntime,
    hasVulkan,
    canInstallCuda: false,
    backends: [],
    cudaDetails: cuda.details
  }

  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 5000, windowsHide: true }
    )
    const gpu = parseNvidiaSmi(stdout)
    if (!gpu) {
      result.reason = '未偵測到 NVIDIA 顯示卡'
      result.hasNvidiaDriver = result.hasNvidiaDriver || false
    } else if (gpu.vramMiB < MIN_VRAM_MIB) {
      result.name = gpu.name
      result.vramMiB = gpu.vramMiB
      result.hasNvidiaDriver = true
      result.reason = `VRAM ${gpu.vramMiB} MiB 不足（需 8GB 以上）`
    } else {
      result.ok = true
      result.name = gpu.name
      result.vramMiB = gpu.vramMiB
      result.hasNvidiaDriver = true
      result.reason = ''
    }
  } catch {
    if (cuda.hasNvidiaDriver) {
      result.reason = '找到 NVIDIA 驅動，但 nvidia-smi 不可用'
    } else {
      result.reason = '未安裝 NVIDIA 驅動或找不到 nvidia-smi'
    }
  }

  // 後端列表：有 Runtime 才標 cuda；Vulkan 獨立
  if (result.ok) {
    if (cuda.hasCudaRuntime) result.backends.push('cuda')
    if (hasVulkan) result.backends.push('vulkan')
    if (result.backends.length === 0) {
      // 仍允許開 GPU（local-llm 會再試並 fallback CPU）
      result.backends.push('cpu-fallback')
    }
  }

  // 有 NVIDIA + 夠 VRAM、但缺 CUDA Runtime → 可自動安裝
  result.canInstallCuda =
    (process.platform === 'win32' || process.platform === 'linux') &&
    result.hasNvidiaDriver &&
    result.vramMiB >= MIN_VRAM_MIB &&
    !cuda.hasCudaRuntime

  if (result.ok && !cuda.hasCudaRuntime && hasVulkan) {
    // 不擋 GPU；提示可用 Vulkan
    result.reason = result.reason || ''
  }

  cached = result
  cacheAt = now
  return result
}

/** 清除快取 */
function clearGpuCapabilityCache() {
  cached = null
  cacheAt = 0
}

module.exports = {
  eligibleDevices,
  detectGpuCapability,
  clearGpuCapabilityCache
}
