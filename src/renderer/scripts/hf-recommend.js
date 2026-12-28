/**
 * AxonDeck — Local SI「執行環境」裡的推薦模型＋推論方式
 *
 * 推薦：語音、翻譯與文件辨識的固定模型（`models.js` 的 registry），標出正在跑的並可卸載。
 * 推論方式：不給選，main 自動偵測（NVIDIA 且 VRAM ≥ 8GB 走 GPU，其餘 CPU），這裡只顯示結果
 * 與 CUDA 環境的安裝按鈕。原本都在設定頁的「本地模型」。
 */

import { electronAPI, showToast, cleanIpcError, openInFilesPage } from './app.js'
import { hasLlamaRuntime } from './model-picker.js'
import { setIcon } from './ws-tool-icons.js'

/** registry 的 kind → 顯示分組（執行環境在「執行環境」分頁，這裡不列） */
const MODEL_GROUPS = [
  ['imagegen', '圖片影像生成（Miroxen，需 NVIDIA）'],
  ['tts', '語音生成'],
  ['asr', '語音辨識'],
  ['llm', '翻譯'],
  ['ocr', '文件辨識（PDF／螢幕翻譯）']
]

let bound = false
/** 最近一次模型狀態 @type {Record<string, any>} */
let latestModels = {}
let cudaInstallInProgress = false
/** router 裡載著的模型 id（跟推薦模型的 key 同名） */
let routerLoaded = new Set()
let breezeReady = false

/** @param {string} id @returns {HTMLElement | null} */
const $ = (id) => document.getElementById(id)

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
  return Math.round(bytes / (1024 * 1024)) + ' MB'
}

async function openModelsFolder(key) {
  try { await openInFilesPage(await electronAPI.models.openFolder(key)) }
  catch (error) { showToast(cleanIpcError(error), 'error') }
}

function bindOnce() {
  if (bound) return
  bound = true
  $('openModelsFolderBtn')?.addEventListener('click', () => void openModelsFolder())
  $('modelsPathText')?.addEventListener('click', () => void openModelsFolder())
  $('installCudaEnvBtn')?.addEventListener('click', () => void onInstallCudaEnv())
  $('refreshGpuEnvBtn')?.addEventListener('click', () => void refreshInference(true))
  electronAPI.models.onProgress(onModelProgress)
  electronAPI.breeze.onStatus((state) => {
    if (!!state?.ready === breezeReady) return
    breezeReady = !!state?.ready
    repaintList()
  })
}

/** @param {string} key */
const isRunning = (key) => key === 'breezetts2q8' ? breezeReady : routerLoaded.has(key)

/**
 * 儀表板每次輪詢都把 router 的模型狀態丟過來；有變才重畫清單
 * @param {Array<{ id: string, status: string }>} [rows]
 */
export function paintRunning(rows) {
  const next = new Set((rows || []).filter((row) => row.status === 'loaded').map((row) => row.id))
  if (next.size === routerLoaded.size && [...next].every((id) => routerLoaded.has(id))) return
  routerLoaded = next
  repaintList()
}

async function unloadRecommend(model, button) {
  button.disabled = true
  button.textContent = '卸載中…'
  try {
    const result = model.key === 'breezetts2q8'
      ? await electronAPI.breeze.unload()
      : await electronAPI.hfmodels.unloadModel(model.key)
    if (!result?.ok) throw new Error(result?.error?.message || '卸載失敗')
    if (model.key === 'breezetts2q8') breezeReady = false
    else routerLoaded.delete(model.key)
    showToast(`已卸載 ${model.label}`, 'success')
  } catch (error) {
    showToast(`卸載失敗: ${cleanIpcError(error)}`, 'error')
  }
  repaintList()
}

/** 進「執行環境」時重抓推薦模型 */
export async function refreshRecommend() {
  bindOnce()
  const list = $('modelList')
  const pathText = $('modelsPathText')
  if (!list || !pathText) return
  const status = await electronAPI.models.status()
  latestModels = status.models || {}
  pathText.textContent = status.root
  pathText.title = status.root
  const breeze = await electronAPI.breeze.status().catch(() => null)
  breezeReady = !!breeze?.data?.ready
  repaintList()
}

function repaintList() {
  const list = $('modelList')
  // 下載中的進度條會被重畫洗掉，下一個進度事件再補回來
  if (!list) return
  list.replaceChildren()
  for (const [kind, title] of MODEL_GROUPS) {
    const group = Object.values(latestModels).filter((m) => m.kind === kind)
    if (!group.length) continue
    const heading = document.createElement('p')
    heading.className = 'model-group-title'
    heading.textContent = title
    list.appendChild(heading)
    for (const model of group) list.appendChild(renderModelItem(model))
  }
}

function renderModelItem(model) {
  const item = document.createElement('div')
  item.className = 'model-item'
  item.dataset.key = model.key

  const needsRuntime = model.requires && !(model.requires === 'llamaruntime'
    ? hasLlamaRuntime(latestModels)
    : latestModels[model.requires]?.downloaded || (model.requires === 'pdfruntime' && latestModels.pdfruntimegpu?.downloaded))
  const stateText = model.downloaded
    ? needsRuntime
      ? `${formatBytes(model.totalBytes)} · 已下載，還缺執行環境`
      : `${formatBytes(model.totalBytes)} · 已下載`
    : model.downloading
      ? '下載中…'
      : needsRuntime
        ? `${formatBytes(model.totalBytes)} · 需搭配執行環境`
        : formatBytes(model.totalBytes)

  const name = document.createElement('p')
  name.className = 'model-name'
  name.textContent = model.label
  const running = model.downloaded && isRunning(model.key)
  if (running) {
    const chip = document.createElement('span')
    chip.className = 'hf-status is-on'
    chip.textContent = '運行中'
    name.append(' ', chip)
  }

  const size = document.createElement('p')
  size.className = model.downloaded ? 'model-size downloaded' : 'model-size'
  size.textContent = stateText

  const info = document.createElement('div')
  info.className = 'model-info'
  info.append(name, size)

  const actions = document.createElement('div')
  actions.className = 'model-actions'

  const row = document.createElement('div')
  row.className = 'model-row'
  row.append(info, actions)

  const progressFill = document.createElement('div')
  progressFill.className = 'model-progress-fill'
  const progress = document.createElement('div')
  progress.className = 'model-progress hidden'
  progress.appendChild(progressFill)

  item.append(row, progress)

  if (model.downloading) {
    actions.appendChild(actionBtn('取消', 'btn-secondary', () => electronAPI.models.cancel(model.key)))
    progress.classList.remove('hidden')
  } else if (model.downloaded) {
    if (running) {
      const unload = actionBtn('卸載', 'btn-primary', () => void unloadRecommend(model, unload))
      actions.appendChild(unload)
    }
    const folder = actionBtn('', 'btn-secondary', () => void openModelsFolder(model.key))
    folder.title = '開啟資料夾'
    folder.setAttribute('aria-label', '開啟資料夾')
    setIcon(folder, 'folder')
    actions.appendChild(folder)
    actions.appendChild(deleteButton(model))
  } else {
    actions.appendChild(actionBtn('下載', 'btn-primary', () => startDownload(model)))
  }
  return item
}

function deleteButton(model) {
  const btn = actionBtn('刪除', 'btn-secondary', async () => {
    // 就地二次確認：模型動輒 1～2.7GB，誤點就要重新下載
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1'
      btn.classList.add('btn-danger')
      btn.textContent = '確定刪除？'
      setTimeout(() => {
        btn.dataset.armed = ''
        btn.classList.remove('btn-danger')
        btn.textContent = '刪除'
      }, 3000)
      return
    }
    try {
      const st = await electronAPI.engine.status()
      if (st.asrLoaded || st.llmLoaded) {
        showToast('請先停止字幕／轉錄再刪除模型', 'error')
        return
      }
      await electronAPI.models.delete(model.key)
      refreshRecommend()
    } catch (e) {
      showToast(`刪除失敗: ${cleanIpcError(e)}`, 'error')
    }
  })
  return btn
}

function actionBtn(text, cls, onClick) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `btn ${cls} btn-sm`
  btn.textContent = text
  btn.addEventListener('click', onClick)
  return btn
}

async function startDownload(model) {
  const promise = electronAPI.models.download(model.key)
  promise.catch(() => {}) // 先標記已處理，避免 refresh 期間出現 unhandled rejection
  await refreshRecommend() // 立刻顯示「下載中」狀態
  try {
    if (model.requires === 'llamaruntime' && !hasLlamaRuntime(latestModels)) {
      showToast('自動安裝建議的執行環境')
      const hw = await electronAPI.hfmodels.hardware()
      if (!hw?.ok) throw new Error(hw?.error?.message || '無法偵測執行環境')
      const list = Array.isArray(hw.data?.installable) ? hw.data.installable : []
      const llama = list.filter((item) => item.key === 'llamaruntime' || item.key === 'llamaruntimecuda')
      const best = llama.find((item) => item.recommended && !item.downloaded)
        || llama.find((item) => !item.downloaded)
      if (best) await electronAPI.models.download(best.key)
    }
    await promise
  } catch (error) {
    const message = cleanIpcError(error)
    if (message.includes('已取消')) showToast('已取消下載')
    else showToast(`下載失敗: ${message}`, 'error')
  }
  await refreshRecommend()
}

function onModelProgress({ key, receivedBytes, totalBytes, stage, cancellable }) {
  const percent = totalBytes > 0 ? Math.min(100, (receivedBytes / totalBytes) * 100) : 0
  // 解壓階段（main 送 stage）已經取消不了，文字照實講、取消鈕停用
  const text = stage || `${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)} (${percent.toFixed(0)}%)`
  const item = $('modelList')?.querySelector(`.model-item[data-key="${key}"]`)
  if (!item) return
  const progress = item.querySelector('.model-progress')
  progress.classList.remove('hidden')
  progress.querySelector('.model-progress-fill').style.width = percent + '%'
  item.querySelector('.model-size').textContent = text
  const cancelBtn = /** @type {HTMLButtonElement|null} */ (item.querySelector('.model-actions .btn'))
  if (cancelBtn) cancelBtn.disabled = !!stage && !cancellable
}

// ===== 推論方式（自動）=====

/**
 * 顯示自動偵測的推論方式與 CUDA 環境列
 * @param {boolean} [forceRefresh]
 */
export async function refreshInference(forceRefresh = false) {
  bindOnce()
  let cap
  try {
    cap = forceRefresh
      ? await electronAPI.system.refreshGpuCapability()
      : await electronAPI.system.gpuCapability()
  } catch {
    cap = { ok: false, reason: '無法偵測 GPU', hasCudaRuntime: false, canInstallCuda: false, backends: [] }
  }
  const backends = Array.isArray(cap?.backends) ? cap.backends.filter((b) => b !== 'cpu-fallback') : []
  const hint = $('hfInferHint')
  if (hint) {
    // 卡名與顯存在上面的計量條，這裡只講自動走哪一邊
    hint.textContent = cap?.ok
      ? `自動：GPU${backends.length ? `（${backends.join(' / ')}）` : ''}。本地翻譯走 GPU。`
      : `自動：CPU（${cap?.reason || '沒有 8GB 以上的 NVIDIA 顯示卡'}）。`
  }

  const hasCuda = !!cap?.hasCudaRuntime
  $('cudaEnvRow')?.classList.toggle('hidden', !(cap?.ok || cap?.canInstallCuda))
  const status = $('cudaEnvStatus')
  if (status && !cudaInstallInProgress) {
    // 按鈕停用後自己會寫「CUDA 已就緒」，旁邊不再複誦
    const text = hasCuda
      ? ''
      : cap?.hasVulkan
        ? '未安裝，目前用 Vulkan，裝了會更快'
        : '未安裝，建議安裝'
    status.textContent = text
    status.classList.toggle('hidden', !text)
  }
  const btn = /** @type {HTMLButtonElement | null} */ ($('installCudaEnvBtn'))
  if (btn) {
    btn.disabled = cudaInstallInProgress || hasCuda || !cap?.canInstallCuda
    btn.textContent = hasCuda ? 'CUDA 已就緒' : '安裝 CUDA 環境'
  }
}

async function onInstallCudaEnv() {
  if (cudaInstallInProgress) return
  cudaInstallInProgress = true
  const btn = /** @type {HTMLButtonElement | null} */ ($('installCudaEnvBtn'))
  const status = $('cudaEnvStatus')
  const bar = $('cudaInstallProgress')
  const fill = $('cudaInstallProgressFill')
  if (btn) btn.disabled = true
  bar?.classList.remove('hidden')
  if (fill) fill.style.width = '5%'
  if (status) {
    status.classList.remove('hidden')
    status.textContent = electronAPI.platform === 'win32' ? '準備安裝…將跳出系統管理員確認（UAC）' : '準備安裝…'
  }

  const unsub = electronAPI.system.onCudaInstallProgress?.((p) => {
    if (status && p?.message) status.textContent = p.message
    if (fill && typeof p?.percent === 'number') fill.style.width = `${Math.max(0, Math.min(100, p.percent))}%`
  })
  try {
    const result = await electronAPI.system.installCudaEnv()
    if (result?.ok) showToast(result.message || 'CUDA 環境已安裝')
    else showToast(result?.message || '安裝失敗', 'error')
  } catch (e) {
    showToast(`安裝失敗：${cleanIpcError(e)}`, 'error')
  } finally {
    cudaInstallInProgress = false
    if (typeof unsub === 'function') unsub()
    bar?.classList.add('hidden')
    if (fill) fill.style.width = '0%'
    await refreshInference(true)
  }
}
