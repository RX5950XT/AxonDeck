/**
 * AxonDeck - 檔案轉錄功能（本地 Qwen3-ASR）
 *
 * 長檔走 main 端 ffmpeg 串流切段（≥2 小時／≥100MB），
 * 不再整檔 decodeAudioData 進 renderer RAM。
 */

import { showToast, getSettings, electronAPI, cleanIpcError, ASR_MODEL_KEY, resolveTranslateModelKey } from './app.js'
import { readScope, parseAsrValue, parseLlmValue, resolveScopedCloud, asrOptions, hasLlamaRuntime } from './model-picker.js'
import { refreshFileHistory } from './live-history.js'
import { registerRetireGuard } from './page-windows.js'

// ===== DOM 元素 =====
let dropZone
let fileInput
let selectFileBtn
let fileInfo
let clearFileBtn
let transcribeOptions
let startTranscribeBtn
let transcribeProgress
let progressBar
let progressFill
let progressText
let progressPercent

// ===== 狀態 =====
let selectedFile = null
/** 重入鎖：避免連點開始轉錄導致雙重 release 卸載進行中模型 */
let isTranscribing = false
registerRetireGuard(() => !isTranscribing)
/** 清除檔案／重開時作廢未完成的 UI 更新 */
let transcribeEpoch = 0
/** 正在翻譯：原文已經有了，這時取消只停翻譯、原文照存 */
let translatingResult = false
let cancelTranslate = false
/** @type {null | (() => void)} */
let unsubFileProgress = null

/**
 * 支援的音訊格式
 */
const SUPPORTED_FORMATS = ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'wma', 'aiff', 'aif', 'webm']

/** 原始檔案上限（與 main file-transcribe 對齊；保證 ≥100MB） */
const MAX_FILE_BYTES = 200 * 1024 * 1024

/**
 * 等瀏覽器畫完一幀（隱藏選項／顯示進度後必須，否則 main 忙載模型時看起來像黑屏）
 *
 * **一定要有逾時**：視窗被遮住或縮到系統匣時 `requestAnimationFrame` 根本不會觸發，
 * 沒有逾時的話整條轉錄流程就永遠卡在「準備中… 1%」（CDP 實測：`document.hidden` 為 true
 * 時 rAF 3 秒內完全沒回呼）。畫面只是好看，卡住的是使用者的工作。
 * @returns {Promise<void>}
 */
function waitForPaint() {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 200)
    requestAnimationFrame(() => requestAnimationFrame(done))
  })
}

/**
 * 初始化檔案轉錄功能
 */
export function initTranscribe() {
  dropZone = document.getElementById('dropZone')
  fileInput = document.getElementById('fileInput')
  selectFileBtn = document.getElementById('selectFileBtn')
  fileInfo = document.getElementById('fileInfo')
  clearFileBtn = document.getElementById('clearFileBtn')
  transcribeOptions = document.getElementById('transcribeOptions')
  startTranscribeBtn = document.getElementById('startTranscribeBtn')
  transcribeProgress = document.getElementById('transcribeProgress')
  // 限定在進度面板內，避免日後其他 .progress-fill 搶到
  progressBar = transcribeProgress.querySelector('.progress-bar')
  progressFill = transcribeProgress.querySelector('.progress-fill')
  progressText = transcribeProgress.querySelector('.progress-text')
  progressPercent = transcribeProgress.querySelector('.progress-percent')

  setupDragAndDrop()
  setupFileSelection()
  setupTranscription()
  refreshFileHistory()
}

/**
 * 設定拖放功能
 */
function setupDragAndDrop() {
  // 整欄都收得到：選了檔之後拖放區會藏起來，再拖一段錄音仍要能換檔
  const host = document.getElementById('sttFileCol') || dropZone
  ;['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
    host.addEventListener(eventName, (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    })
  })

  ;['dragenter', 'dragover'].forEach(eventName => {
    host.addEventListener(eventName, () => {
      dropZone.classList.add('dragover')
      host.classList.add('dragover')
    })
  })

  ;['dragleave', 'drop'].forEach(eventName => {
    host.addEventListener(eventName, () => {
      dropZone.classList.remove('dragover')
      host.classList.remove('dragover')
    })
  })

  host.addEventListener('drop', handleFileDrop)

  dropZone.addEventListener('click', (e) => {
    if (e.target === dropZone || e.target.closest('.drop-zone-content')) {
      if (!e.target.closest('button, select, .custom-select')) {
        fileInput.click()
      }
    }
  })
}

/**
 * 設定檔案選擇功能
 */
function setupFileSelection() {
  selectFileBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    fileInput.click()
  })

  fileInput.addEventListener('change', (e) => {
    if (e.target.files.length > 0) {
      handleFileSelect(e.target.files[0])
    }
  })

  clearFileBtn.addEventListener('click', clearFile)
}

/** 跟 main `stt-archive` 的錄音檔名同一條：renderer 只帶這個，路徑由 main 組 */
const REC_NAME = /^rec-\d{13}\.webm$/
const REC_DRAG = 'application/x-axondeck-recording'

/**
 * 錄音機的檔當成這一頁的檔案。只收檔名，路徑向 main 要（不採用拖曳資料裡的路徑）。
 * @param {string | { name?: string }} recOrName
 */
export async function useRecording(recOrName) {
  const name = typeof recOrName === 'string' ? recOrName : recOrName?.name
  if (typeof name !== 'string' || !REC_NAME.test(name)) {
    showToast('錄音檔名無效', 'error')
    return
  }
  if (isTranscribing) {
    showToast('正在轉錄，等這份跑完再換檔', 'error')
    return
  }
  const res = await electronAPI.sttArchive?.resolveRecording?.(name)
  if (!res?.ok || typeof res.data?.path !== 'string') {
    showToast(res?.error?.message || '找不到這段錄音', 'error')
    return
  }
  handleFileSelect({ name: res.data.name || name, size: res.data.size, path: res.data.path })
}

/**
 * 拖進來的若是錄音清單的一列，只認檔名；外部檔案維持原本的 File。
 * @param {DataTransfer | null} dt
 * @returns {string}
 */
function recordingNameFromTransfer(dt) {
  if (!dt) return ''
  const custom = dt.getData(REC_DRAG)
  if (REC_NAME.test(custom)) return custom
  if (dt.files && dt.files.length > 0) return ''
  const text = (dt.getData('text/plain') || '').trim()
  return REC_NAME.test(text) ? text : ''
}

/**
 * 處理拖放的檔案
 * @param {DragEvent} e
 */
function handleFileDrop(e) {
  const files = e.dataTransfer?.files
  if (files && files.length > 0) {
    handleFileSelect(files[0])
    return
  }
  const name = recordingNameFromTransfer(e.dataTransfer)
  if (name) useRecording(name).catch(() => showToast('找不到這段錄音', 'error'))
}

/**
 * 處理選擇的檔案
 * @param {File | { name: string, size: number, path: string }} file 錄音機的檔不是 File，只帶絕對路徑
 */
function handleFileSelect(file) {
  // 拖放與檔案選擇器也會走到這裡：轉錄中換檔會讓結果掛到新檔名下
  if (isTranscribing) {
    showToast('正在轉錄，等這份跑完再換檔', 'error')
    return
  }
  const extension = file.name.split('.').pop().toLowerCase()
  if (!SUPPORTED_FORMATS.includes(extension)) {
    showToast(`不支援的格式: ${extension}`, 'error')
    return
  }

  if (file.size > MAX_FILE_BYTES) {
    showToast(
      `檔案過大（${formatFileSize(file.size)}），上限 ${formatFileSize(MAX_FILE_BYTES)}`,
      'error'
    )
    return
  }

  selectedFile = file

  const fileName = fileInfo.querySelector('.file-name')
  const fileSize = fileInfo.querySelector('.file-size')

  fileName.textContent = file.name
  fileName.title = file.name
  fileSize.textContent = formatFileSize(file.size)

  dropZone.classList.add('hidden')
  fileInfo.classList.remove('hidden')
  transcribeOptions.classList.remove('hidden')
}

/**
 * 清除選擇的檔案
 */
function clearFile() {
  if (isTranscribing) return
  selectedFile = null
  fileInput.value = ''
  transcribeEpoch++
  electronAPI.localAsr.cancelFileTranscribe?.().catch(() => {})

  dropZone.classList.remove('hidden')
  fileInfo.classList.add('hidden')
  transcribeOptions.classList.add('hidden')
  transcribeProgress.classList.add('hidden')
}

/**
 * 格式化檔案大小
 * @param {number} bytes
 * @returns {string}
 */
function formatFileSize(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

/**
 * 設定轉錄功能
 */
function setupTranscription() {
  startTranscribeBtn.addEventListener('click', startTranscription)
  document.getElementById('cancelTranscribeBtn')?.addEventListener('click', cancelTranscription)
}

function cancelTranscription() {
  if (!isTranscribing) return
  if (translatingResult) {
    cancelTranslate = true
    if (progressText) progressText.textContent = '正在停止翻譯，原文會保留…'
    electronAPI.localAsr.cancelFileTranscribe?.().catch(() => {})
    return
  }
  transcribeEpoch++
  electronAPI.localAsr.cancelFileTranscribe?.().catch(() => {})
  transcribeProgress.classList.add('hidden')
  transcribeOptions.classList.remove('hidden')
  showToast('已取消轉錄')
}

/**
 * 解析本機絕對路徑
 * @param {File} file
 * @returns {string}
 */
function resolveLocalPath(file) {
  if (!file) return ''
  if (!(file instanceof File)) return typeof file.path === 'string' ? file.path : ''
  if (typeof electronAPI.getPathForFile === 'function') {
    const p = electronAPI.getPathForFile(file)
    if (p) return p
  }
  // 舊 Electron 後援
  if (typeof file.path === 'string' && file.path) return file.path
  return ''
}

/**
 * 訂閱 main 端串流進度
 * @param {number} epoch
 */
function subscribeFileProgress(epoch) {
  unsubscribeFileProgress()
  if (typeof electronAPI.localAsr.onFileProgress !== 'function') return
  unsubFileProgress = electronAPI.localAsr.onFileProgress((p) => {
    if (epoch !== transcribeEpoch || !p) return
    // main 回報 0–88；翻譯階段 renderer 接 90–100
    const pct = typeof p.percent === 'number' ? Math.min(88, p.percent) : 10
    updateProgress(pct, p.text || '轉錄中…')
  })
}

function unsubscribeFileProgress() {
  if (typeof unsubFileProgress === 'function') {
    try { unsubFileProgress() } catch { /* ignore */ }
  }
  unsubFileProgress = null
}

/**
 * 開始轉錄
 */
async function startTranscription() {
  if (!selectedFile || isTranscribing) {
    if (!selectedFile) showToast('請先選擇檔案', 'error')
    return
  }

  if (selectedFile.size > MAX_FILE_BYTES) {
    showToast(
      `檔案過大（${formatFileSize(selectedFile.size)}），上限 ${formatFileSize(MAX_FILE_BYTES)}`,
      'error'
    )
    return
  }

  const filePath = resolveLocalPath(selectedFile)
  if (!filePath) {
    showToast('無法取得檔案路徑，請改用「選擇檔案」從本機選取', 'error')
    return
  }

  isTranscribing = true
  startTranscribeBtn.disabled = true
  clearFileBtn.disabled = true
  const epoch = ++transcribeEpoch

  // 立刻切到進度 UI 並等一幀，避免 await 載模型時畫面還停在空白深色區
  transcribeOptions.classList.add('hidden')
  transcribeProgress.classList.remove('hidden')
  updateProgress(1, '準備中…')
  await waitForPaint()

  let acquired = false
  subscribeFileProgress(epoch)

  try {
    if (epoch !== transcribeEpoch) return

    updateProgress(2, '讀取設定…')
    const settings = await getSettings()
    const status = await electronAPI.models.status()
    // 辨識／翻譯跟即時字幕共用（main 把 file 與 live 收成同一份）
    const scope = await readScope('file')
    const asrChoice = parseAsrValue(scope.asr)
    const llmChoice = parseLlmValue(scope.llm)
    const useCloudAsr = asrChoice.engine === 'cloud'

    if (!useCloudAsr) {
      const asrKey = asrChoice.modelKey || ASR_MODEL_KEY
      const asrDef = status.models?.[asrKey]
      if (!asrDef?.downloaded) {
        throw new Error(`本地語音模型（${asrDef?.label || asrKey}）尚未下載，請到 Local SI → 推薦下載`)
      }
      if (asrDef.requires && !hasLlamaRuntime(status.models)) {
        throw new Error('還缺執行環境，請到 Local SI → 執行環境安裝')
      }
    }
    if (useCloudAsr && !asrOptions(status.models, settings).find((o) => o.value === scope.asr)?.ready) {
      throw new Error('目前選用的雲端轉錄設定缺少 API URL 或 API Key，請到設定 → 模型設定確認')
    }

    const language = sharedLanguage()
    const willTranslate = language !== 'auto'
    if (willTranslate && llmChoice.mode === 'local') {
      const llmKey = resolveTranslateModelKey({ localTranslateModel: llmChoice.modelKey }, status.models)
      if (!status.models?.[llmKey]?.downloaded) {
        throw new Error('本地翻譯模型未下載，請先到 Local SI → 推薦下載')
      }
    }
    if (willTranslate && llmChoice.mode === 'cloud' && !resolveScopedCloud(settings, scope.llm).ready) {
      throw new Error('雲端翻譯未設定，請在這頁挑「翻譯模型」')
    }

    // 本地：先載 ASR；雲端 ASR 不載 sherpa（串流過程長，LLM 等 ASR 完再載）
    if (useCloudAsr) {
      updateProgress(8, '準備雲端轉錄…')
      await waitForPaint()
      const warm = await electronAPI.engine.acquire('file', { asr: false, llm: false })
      // 雲端可無模型；仍佔 owner 以便之後補 LLM
      if (!warm.ok && warm.asrLoaded === false && warm.llmLoaded === false) {
        // ok 在 asr/llm 皆不需時應為 true
      }
      acquired = true
    } else {
      updateProgress(8, '載入 ASR 模型…')
      await waitForPaint()
      const warmAsr = await electronAPI.engine.acquire('file', { asr: true, llm: false })
      if (!warmAsr.ok) {
        throw new Error((warmAsr.warnings && warmAsr.warnings[0]) || 'ASR 模型載入失敗')
      }
      acquired = true
    }
    if (epoch !== transcribeEpoch) return

    updateProgress(10, useCloudAsr ? '正在雲端轉錄…' : '正在解碼並轉錄…')
    await waitForPaint()

    // 模型由 main 讀 store 決定（這一頁的 `fileAsr`），renderer 不指定
    const asrResult = await electronAPI.localAsr.transcribeFile({
      filePath,
      lang: language
    })
    if (epoch !== transcribeEpoch) return

    let result = (asrResult && asrResult.text) || ''
    let warning = typeof asrResult?.warning === 'string' ? asrResult.warning : ''

    if (result && willTranslate) {
      try {
        if (llmChoice.mode === 'local') {
          updateProgress(90, '載入翻譯模型…')
          await waitForPaint()
          const warmLlm = await electronAPI.engine.acquire('file', {
            asr: !useCloudAsr,
            llm: true
          })
          if (!warmLlm.ok) {
            throw new Error((warmLlm.warnings && warmLlm.warnings[0]) || '翻譯模型載入失敗')
          }
        }
        updateProgress(92, '正在翻譯…')
        translatingResult = true
        cancelTranslate = false
        const translated = await translateLong(result, language)
        result = translated.text
        if (translated.note) warning = warning ? `${warning} ${translated.note}` : translated.note
      } catch (error) {
        const note = `翻譯沒有完成：${cleanIpcError(error)}`
        warning = warning ? `${warning} ${note}` : note
      } finally {
        translatingResult = false
      }
    }

    if (epoch !== transcribeEpoch) return

    updateProgress(100, warning ? '已保留完成的部分' : '轉錄完成！')
    await new Promise((r) => setTimeout(r, 350))
    if (epoch !== transcribeEpoch) return
    await saveTranscript(result)
    if (warning) showToast(warning, 'error')
  } catch (error) {
    console.error('轉錄失敗:', error)
    if (epoch === transcribeEpoch) {
      const msg = cleanIpcError(error)
      // 取消不噴錯誤 toast
      if (!/取消|cancel/i.test(msg)) {
        showToast(`轉錄失敗: ${msg}`, 'error')
      }
      transcribeProgress.classList.add('hidden')
      transcribeOptions.classList.remove('hidden')
    }
  } finally {
    unsubscribeFileProgress()
    if (acquired) {
      await electronAPI.engine.release('file').catch(() => {})
    }
    isTranscribing = false
    startTranscribeBtn.disabled = false
    clearFileBtn.disabled = false
  }
}

/**
 * 長文翻譯：按行分組（每組 ≤2000 字，對齊 8192 ctx）逐組翻譯。
 * 中途失敗或取消時，翻好的留著、後面接原文，不把前面的白費掉。
 * @returns {Promise<{ text: string, note: string }>} note＝沒翻完的說明
 */
async function translateLong(text, targetLang) {
  const groups = []
  let current = ''
  for (const line of text.split('\n')) {
    if (current && current.length + line.length > 2000) {
      groups.push(current)
      current = ''
    }
    current += (current ? '\n' : '') + line
  }
  if (current) groups.push(current)

  const results = []
  let prevSrc = ''
  let prevTr = ''
  const total = groups.length
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]
    if (total > 1) {
      updateProgress(92 + ((i + 1) / total) * 6, `正在翻譯… (${i + 1}/${total})`)
    }
    let translated
    try {
      if (cancelTranslate) throw new Error('已取消')
      translated = await electronAPI.translate(group, targetLang, {
        previousSource: prevSrc,
        previousTranslation: prevTr,
        mode: 'file',
        scope: 'file'
      })
    } catch (error) {
      return {
        text: [...results, ...groups.slice(i)].join('\n'),
        note: `翻譯只完成 ${i}/${total} 段，後面保留原文：${cancelTranslate ? '已取消' : cleanIpcError(error)}`
      }
    }
    results.push(translated)
    // 下一組前文：僅在有非 identity 譯文時延續（與 live buildContextPair 一致）
    if (translated && translated.trim() !== group.trim()) {
      prevSrc = group
      prevTr = translated
    }
  }
  return { text: results.join('\n'), note: '' }
}

/** 轉錄和即時字幕共用右邊那顆目標語言 */
function sharedLanguage() {
  const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('liveLanguage'))
  return sel?.value || 'zh-TW'
}

/**
 * 轉完存進轉錄紀錄並展開。存檔失敗就先放剪貼簿，轉了半天的結果不能丟。
 * @param {string} text
 */
async function saveTranscript(text) {
  transcribeProgress.classList.add('hidden')
  transcribeOptions.classList.remove('hidden')
  if (!text.trim()) {
    showToast('未辨識到語音內容', 'error')
    return
  }
  try {
    const res = await electronAPI.sttArchive.saveFileTranscript({ name: selectedFile?.name || '', text })
    if (!res?.ok) throw new Error(res?.error?.message || '存檔失敗')
    await refreshFileHistory(res.data)
  } catch (error) {
    await navigator.clipboard.writeText(text).catch(() => {})
    showToast(`轉錄紀錄沒存成功，結果已複製到剪貼簿：${cleanIpcError(error)}`, 'error')
  }
}

/**
 * 更新進度
 * @param {number} percent
 * @param {string} text
 */
function updateProgress(percent, text) {
  const p = Math.max(0, Math.min(100, Math.round(percent)))
  if (progressFill) progressFill.style.width = p + '%'
  if (progressBar) progressBar.setAttribute('aria-valuenow', String(p))
  if (progressText) progressText.textContent = text
  if (progressPercent) progressPercent.textContent = p + '%'
}
