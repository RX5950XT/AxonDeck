/**
 * Axon 獨立設定頁：記憶與模型、擴充工具（MCP）、Skills、網路搜尋。改了自動存。
 */
import { openSettingsPage, showToast } from './app.js'
import { el } from './axon-view.js'
import { syncCustomSelects } from './custom-select.js'
import { bindTablistKeys } from './tablist-keys.js'

const $ = (id) => document.getElementById(id)
const IS_MAC = window.electronAPI.platform === 'darwin'
const IS_LINUX = window.electronAPI.platform === 'linux'
const MAC_KEYS = { CommandOrControl: '⌘', Command: '⌘', Control: '⌃', Alt: '⌥', Shift: '⇧' }
const KEYS = [['exa', 'axonKeyExa'], ['tavily', 'axonKeyTavily'], ['firecrawl', 'axonKeyFirecrawl']]
const TAB_KEY = 'axonSettingsTab'
const MAX_MEMORY_CHARS = 6000
const VOICE_PREVIEW_FILES = import.meta.glob('../assets/voice-previews/*.ogg', { eager: true, import: 'default' })
const VOICE_PREVIEW_URLS = Object.fromEntries(
  Object.entries(VOICE_PREVIEW_FILES).map(([file, url]) => [file.split('/').pop().replace(/\.ogg$/i, '').toLowerCase(), url])
)
const VOICE_PRESETS = Object.freeze([
  ['', '自動（模型預設）'],
  ['Aoede', 'Aoede（明亮自然）'],
  ['Kore', 'Kore（沉穩清晰）'],
  ['Puck', 'Puck（活潑親切）'],
  ['Charon', 'Charon（低沉穩重）'],
  ['Fenrir', 'Fenrir（有力渾厚）'],
  ['Zephyr', 'Zephyr（柔和輕快）'],
  ['Leda', 'Leda（溫潤知性）'],
  ['Orus', 'Orus（俐落專業）'],
  ['marin', 'Marin（通用自然）'],
  ['alloy', 'Alloy（中性清晰）']
])

function switchRow({ name, description, on }, onChange) {
  const row = el('label', 'axon-switch')
  const words = el('span')
  words.append(el('strong', '', name))
  if (description) words.append(el('small', '', description))
  const box = el('input', 'switch')
  box.type = 'checkbox'
  box.checked = on
  box.addEventListener('change', () => onChange(box.checked))
  row.append(words, box)
  return row
}

/**
 * @param {{ api: any, call: (promise: Promise<any>) => Promise<any>, onSaved: (state: any) => void }} deps
 */
export function initAxonSettings({ api, call, onSaved }) {
  const view = $('axonSettingsView')
  const tabs = [...view.querySelectorAll('.axon-set-tab')]
  const panels = [...view.querySelectorAll('.axon-set-panel')]
  let activeTab = localStorage.getItem(TAB_KEY) || 'general'
  if (!tabs.some((tab) => tab.dataset.tab === activeTab)) activeTab = 'general'
  let memory = ''
  let mcpRows = []
  let skillRows = []
  let wakeDevices = []
  let gazeCameras = []
  let saveTimer = 0
  let recordingHotkey = false
  let currentHotkey = ''
  let wayland = false
  let wakeBusy = false
  let gazeBusy = false
  let gazeCalibrating = false
  /** 最近一次的狀態：上面幾個「忙」清掉之後要拿它重畫，不然按鈕會停在忙的樣子 */
  let lastWake = null
  let lastGaze = null
  /** @type {HTMLAudioElement | null} */
  let previewAudio = null

  function stopVoicePreview() {
    if (previewAudio) {
      previewAudio.pause()
      previewAudio.currentTime = 0
      previewAudio = null
    }
    const btn = $('axonVoicePreview')
    if (btn) btn.textContent = '試聽'
  }

  function previewUrlFor(voiceName) {
    const key = (voiceName || 'aoede').toLowerCase()
    return VOICE_PREVIEW_URLS[key] || VOICE_PREVIEW_URLS.aoede || ''
  }

  function toggleVoicePreview() {
    if (previewAudio) { stopVoicePreview(); return }
    const voice = $('axonVoiceName')?.value || ''
    const url = previewUrlFor(voice)
    if (!url) { showToast('這個聲線還沒有試聽範例', 'error'); return }
    const audio = new Audio(url)
    previewAudio = audio
    const btn = $('axonVoicePreview')
    if (btn) btn.textContent = '停止'
    audio.addEventListener('ended', stopVoicePreview)
    audio.addEventListener('error', () => { stopVoicePreview(); showToast('試聽播放失敗', 'error') })
    void audio.play().catch(() => { stopVoicePreview(); showToast('無法播放試聽音檔', 'error') })
  }

  const attempt = async (promise) => {
    try { return await call(promise) } catch (error) { showToast(error.message, 'error'); return undefined }
  }
  const save = async (patch) => {
    const state = await attempt(api.configure(patch))
    if (state) onSaved(state)
    return Boolean(state)
  }

  function setTab(next) {
    activeTab = next
    try { localStorage.setItem(TAB_KEY, next) } catch { /* 略過 */ }
    for (const tab of tabs) {
      const on = tab.dataset.tab === next
      tab.classList.toggle('is-active', on)
      tab.setAttribute('aria-selected', String(on))
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.panel !== next
    }
  }

  function updateCounter() {
    const len = $('axonMemory').value.trim().length
    $('axonMemoryCounter').textContent = `${len.toLocaleString('en-US')} / ${MAX_MEMORY_CHARS.toLocaleString('en-US')} 字`
  }

  function flashSaved(msg = '已自動儲存') {
    const hint = $('axonMemoryStatus')
    hint.textContent = msg
    clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => { hint.textContent = '' }, 1800)
  }

  function showMemory(text) {
    memory = text
    $('axonMemory').value = text
    updateCounter()
  }

  async function saveMemory() {
    if (view.hidden) return true
    const text = $('axonMemory').value
    if (text.trim() === memory.trim()) return true
    const saved = await attempt(api.saveMemory(text, memory))
    if (saved === undefined) return false
    showMemory(saved)
    flashSaved()
    return true
  }

  function showKey(id, filled) {
    $(id).value = ''
    $(id).placeholder = filled ? '已填，要換就直接貼新的並按 Enter' : '貼上 API Key（不填就用免費額度）'
    $(`${id}Clear`).hidden = !filled
    const stateEl = $(`${id}State`)
    stateEl.textContent = filled ? '已設定' : '使用免費額度'
    stateEl.classList.toggle('is-filled', filled)
  }

  async function saveKey(name, id, value) {
    if (await save({ searchKeys: { [name]: value } })) showKey(id, Boolean(value))
  }

  function renderSwitchList(boxId, rows, query, emptyAll, onToggle) {
    const box = $(boxId)
    const needle = String(query || '').trim().toLowerCase()
    const visible = needle
      ? rows.filter((row) => row.name.toLowerCase().includes(needle) || String(row.description || '').toLowerCase().includes(needle))
      : rows
    if (!rows.length) {
      box.replaceChildren(el('p', 'axon-switches-empty', emptyAll))
      return
    }
    if (!visible.length) {
      box.replaceChildren(el('p', 'axon-switches-empty', `找不到符合「${query.trim()}」的項目。`))
      return
    }
    box.replaceChildren(...visible.map((row) => switchRow(row, (on) => onToggle(row.name, on))))
  }

  function updateTabCounts() {
    const mcpOn = mcpRows.filter((r) => r.on).length
    const skillOn = skillRows.filter((r) => r.on).length
    $('axonMcpTabCount').textContent = mcpRows.length ? `${mcpOn}/${mcpRows.length}` : ''
    $('axonSkillsTabCount').textContent = skillRows.length ? `${skillOn}/${skillRows.length}` : ''
  }

  function renderMcp() {
    renderSwitchList('axonMcp', mcpRows, $('axonMcpFilter').value, '還沒有裝。到「AI 設定」頁加了就會出現在這裡。', (name, on) => {
      mcpRows = mcpRows.map((row) => (row.name === name ? { ...row, on } : row))
      updateTabCounts()
      void save({ offMcp: mcpRows.filter((row) => !row.on).map((row) => row.name) })
    })
  }

  function renderSkills() {
    renderSwitchList('axonSkills', skillRows, $('axonSkillsFilter').value, '還沒有 Skills。', (name, on) => {
      skillRows = skillRows.map((row) => (row.name === name ? { ...row, on } : row))
      updateTabCounts()
      void save({ offSkills: skillRows.filter((row) => !row.on).map((row) => row.name) })
    })
  }

  function showModelSelect(id, rows, value, emptyLabel) {
    const box = $(id)
    const many = new Set(rows.map((row) => row.group)).size > 1
    box.replaceChildren(...rows.map(({ value: v, id: modelId, group }) => new Option(many ? `${modelId}（${group}）` : modelId, v)))
    if (!rows.length) box.append(new Option(emptyLabel, ''))
    box.value = value
    box.disabled = !rows.length
  }

  function showExtraModels({ imageModels, voiceModels, settings }) {
    showModelSelect('axonVoiceModel', voiceModels || [], settings.voiceModel || '', '尚未在模型設定加入即時語音模型')
    showModelSelect('axonImageModel', imageModels || [], settings.imageModel || '', '尚未在模型設定加入生圖模型')
    const voiceBox = $('axonVoiceName')
    if (voiceBox) {
      const available = VOICE_PRESETS.filter(([v]) => !v || Boolean(VOICE_PREVIEW_URLS[v.toLowerCase()]))
      voiceBox.replaceChildren(...available.map(([value, label]) => new Option(label, value)))
      voiceBox.value = available.some(([v]) => v === (settings.voiceName || '')) ? (settings.voiceName || '') : ''
      voiceBox.disabled = !(voiceModels || []).length
    }
    const previewBtn = $('axonVoicePreview')
    if (previewBtn) previewBtn.disabled = !Object.keys(VOICE_PREVIEW_URLS).length
    syncCustomSelects()
  }

  function formatHotkey(acc) {
    if (!acc) return '未設定（點此錄製）'
    if (IS_MAC) return acc.split('+').map((key) => MAC_KEYS[key] || key).join(' ')
    return acc.replace(/CommandOrControl/g, 'Ctrl').replace(/Control/g, 'Ctrl').replace(/\+/g, ' + ')
  }

  /** index.html 寫的是 Windows 的說法，這裡換成 Mac／Linux 實際的樣子（排程頁也有一句，所以拿到狀態就換，不等打開設定） */
  function showPlatformNotes(onWayland) {
    wayland = Boolean(onWayland)
    if (!IS_MAC && !IS_LINUX) return
    $('axonScheduleNote').textContent = 'AxonDeck 開著就會自動執行（關掉視窗、留在背景也算）；沒開而錯過的，下次打開會補做一次。'
    if (IS_MAC) $('axonHotkeyNote').textContent = '例如 ⇧⌘A'
    $('axonGlowNote').textContent = wayland
      ? 'Wayland 桌面不允許程式在螢幕上蓋一層不擋滑鼠的畫面，所以沒有亮邊，也不能在螢幕上框出目標。Axon 看畫面時，系統會先跳視窗讓你選要分享哪裡。'
      : '當 Axon 截圖查看你的螢幕時，那塊螢幕四邊會亮起柔和光邊提醒，也不會擋住滑鼠。'
    if (!wayland) return
    $('axonGazeNote').textContent = 'Wayland 桌面不讓程式自己搬視窗，懸浮視窗不會跟著你的頭換螢幕；要換位置，請按住它的標題列拖過去。'
    $('axonHotkeyNote').textContent = '預設關閉。Wayland 的快捷鍵由桌面決定要不要給：第一次可能會跳出同意視窗；按了沒反應，請到系統設定的鍵盤快速鍵查看。'
    $('axonOverlayNote').textContent = '叫出 Axon 主對話，支援打字、拖檔、看畫面與一鍵切回主視窗。Wayland 桌面不能固定在最上層，按住標題列可以自己移動。'
    $('axonTestGlow').disabled = true
    $('axonScreenGlow').disabled = true
  }

  /** 選過但現在沒接的裝置要列出來：默默顯示成「自動」的話，看到的跟實際設定對不上 */
  function renderDevices(id, autoLabel, rows, selectedId = '') {
    const missing = selectedId && !rows.some((row) => row.id === selectedId)
    $(id).replaceChildren(
      new Option(autoLabel, ''),
      ...(missing ? [new Option('上次選的裝置（沒接上）', selectedId)] : []),
      ...rows.map((row) => new Option(row.name, row.id))
    )
    $(id).value = selectedId
    syncCustomSelects()
  }

  function showGazeState(gaze, enabledOverride) {
    lastGaze = gaze
    const card = $('axonGazeCard')
    const toggle = $('axonGazeEnabled')
    const badge = $('axonGazeState')
    const calBtn = $('axonGazeCalibrate')
    const clearBtn = $('axonGazeClearCal')
    const camBox = $('axonGazeCamera')
    const hintEl = $('axonGazeHint')
    if (!card || !toggle || !badge) return
    const supported = gaze?.supported !== false
    const enabled = enabledOverride !== undefined ? Boolean(enabledOverride) : Boolean(gaze?.enabled)
    const multi = (Number(gaze?.displayCount) || 0) >= 2
    const calibrating = Boolean(gaze?.calibrating) || gazeCalibrating
    const downloading = gaze?.state === 'downloading' || gazeBusy
    const calibrated = Boolean(gaze?.calibrated)

    toggle.checked = enabled
    toggle.disabled = !supported || downloading || calibrating
    if (camBox) camBox.disabled = !supported || downloading || calibrating
    calBtn.disabled = !supported || downloading || (!multi && !calibrating)
    calBtn.textContent = calibrating
      ? (gaze?.calibrating?.step ? `取消校準（${gaze.calibrating.step}/${gaze.calibrating.total}）` : '取消校準')
      : (calibrated ? '重新校準' : '快速校準')
    calBtn.classList.toggle('btn-secondary', calibrating)
    calBtn.classList.toggle('btn-primary', !calibrating)
    clearBtn.hidden = !calibrated || calibrating || downloading

    const gazeBody = $('axonGazeBody')
    if (gazeBody) gazeBody.hidden = !supported || (!enabled && !calibrating && !downloading && !gaze?.error)

    const labels = {
      tracking: gaze?.lookingDisplayLabel ? `看著${gaze.lookingDisplayLabel}` : (gaze?.face ? '追蹤中' : '等待臉部'),
      starting: '啟動鏡頭…',
      calibrating: '校準中…',
      downloading: '下載中…',
      standby: multi ? '待命中（開懸浮窗啟動）' : '單螢幕待命',
      error: '發生錯誤',
      off: '已關閉'
    }
    badge.textContent = !supported
      ? (wayland ? 'Wayland 不支援' : '這個版本沒有附追蹤元件')
      : (labels[gaze?.state] || (enabled ? '待命中' : '已關閉'))
    badge.classList.toggle('is-filled', gaze?.state === 'tracking' || gaze?.state === 'calibrating')

    if (!supported && !wayland) $('axonGazeNote').textContent = '有好幾個螢幕時，按住懸浮視窗的標題列拖到另一個螢幕，它就會換過去。'

    const screensBox = $('axonGazeDisplays')
    if (screensBox) {
      const rows = Array.isArray(gaze?.displays) ? gaze.displays : []
      screensBox.hidden = !rows.length
      if (rows.length) {
        screensBox.replaceChildren(...rows.map((d) => {
          const pill = el('span', d.looking ? 'axon-gaze-screen is-looking' : 'axon-gaze-screen')
          const tags = [d.pos]
          if (d.primary) tags.push('主')
          if (d.portrait) tags.push('直立')
          pill.append(
            el('span', 'axon-gaze-dot'),
            document.createTextNode(`螢幕 ${d.index} · ${tags.join('/')} · ${d.width}×${d.height}${d.looking ? ' · 注視中' : ''}`)
          )
          return pill
        }))
      }
    }

    let hint = ''
    if (gaze?.error) {
      hint = gaze.state === 'error' && enabled ? `${gaze.error}處理好後再按一次開關就會重試；要關掉，先收起懸浮視窗再按。` : gaze.error
    } else if (gaze?.progress) {
      hint = `${gaze.progress.label}（${gaze.progress.percent}%）`
    } else if (calibrating && gaze?.calibrating?.displayLabel) {
      hint = `請自然看著亮邊的「${gaze.calibrating.displayLabel}」（${gaze.calibrating.step}/${gaze.calibrating.total}）`
    } else if (!multi) {
      hint = '目前僅 1 塊螢幕，接上多螢幕後就會自動依視線切換。'
    } else if (gaze?.calibrationStale) {
      hint = '螢幕配置已變動，建議點「重新校準」重新對齊。'
    } else if (calibrated) {
      hint = `已校準 ${gaze.calibratedCount} 塊螢幕。`
    } else {
      hint = '已自動對應螢幕位置；若鏡頭不在正中或螢幕間距不均，點「快速校準」對齊。'
    }
    hintEl.textContent = hint
    hintEl.hidden = !hint
    hintEl.classList.toggle('is-error', Boolean(gaze?.error || gaze?.calibrationStale))
  }

  function showOverlaySettings(settings, wake = null, gaze = null) {
    currentHotkey = settings.overlayHotkey || ''
    const btn = $('axonHotkeyBtn')
    btn.classList.remove('is-recording')
    btn.textContent = formatHotkey(currentHotkey)
    $('axonHotkeyClear').hidden = !currentHotkey
    $('axonScreenGlow').checked = settings.screenGlow !== false
    const remindBox = $('axonRemindVoice')
    if (remindBox) remindBox.checked = settings.remindVoice !== false
    const phraseEl = $('axonWakePhrase')
    if (phraseEl && document.activeElement !== phraseEl) phraseEl.value = settings.wakeWordPhrase || 'Hey Axon'
    renderDevices('axonWakeDevice', '自動（實體麥克風）', wakeDevices, settings.wakeWordDevice)
    renderDevices('axonGazeCamera', '自動（第一顆實體鏡頭）', gazeCameras, settings.gazeCamera)
    if (wake) showWakeState(wake, settings.wakeWordEnabled)
    if (gaze) showGazeState(gaze, settings.gazeEnabled)
  }

  function showWakeState(wake, enabledOverride) {
    lastWake = wake
    const enabled = enabledOverride !== undefined ? Boolean(enabledOverride) : Boolean(wake?.enabled)
    const toggle = $('axonWakeEnabled')
    const stateEl = $('axonWakeState')
    const installBtn = $('axonWakeInstall')
    const removeBtn = $('axonWakeRemove')
    const hintEl = $('axonWakeHint')
    if (!toggle || !stateEl) return
    const installed = Boolean(wake?.installed)
    const downloading = wake?.state === 'downloading' || wakeBusy
    toggle.checked = enabled
    toggle.disabled = !wake?.supported || downloading
    installBtn.hidden = installed
    installBtn.disabled = !wake?.supported || downloading
    installBtn.textContent = downloading
      ? (wake?.progress ? `${wake.progress.label} ${wake.progress.percent}%` : '下載中…')
      : `下載模型（約 ${wake?.downloadMb || 45} MB）`
    removeBtn.hidden = !installed || downloading
    removeBtn.disabled = downloading

    const labels = {
      listening: '聆聽中',
      paused: '通話中暫停',
      starting: '啟動中…',
      downloading: '下載中…',
      error: '發生錯誤',
      stopped: installed ? (enabled ? '待命中' : '已關閉') : '尚未下載'
    }
    stateEl.textContent = wake?.supported === false ? '這個版本沒有附引擎' : (labels[wake?.state] || (installed ? '已就緒' : '尚未下載'))
    stateEl.classList.toggle('is-filled', wake?.state === 'listening')

    const hint = wake?.error
      || (wake?.progress ? `${wake.progress.label}（${wake.progress.percent}%）` : '')
      || (wake?.lastWake ? `最近已觸發：「${wake.lastWake.keyword}」` : '')
    hintEl.textContent = hint
    hintEl.hidden = !hint
    hintEl.classList.toggle('is-error', Boolean(wake?.error))

    const wakeBody = $('axonWakeBody')
    // 下載過就一直看得到，不然關掉之後找不到「移除模型」
    if (wakeBody) wakeBody.hidden = !wake?.supported || (!enabled && !installed && !downloading && !wake?.error)

    const meterRow = $('axonWakeMeterRow')
    const devEl = $('axonWakeActiveDevice')
    const fillEl = $('axonWakeMeterFill')
    if (meterRow && devEl && fillEl) {
      const showMeter = wake?.state === 'listening'
      meterRow.hidden = !showMeter
      if (showMeter) {
        devEl.textContent = wake.device ? `收音裝置：${wake.device}` : '收音中…'
        const pct = Math.max(4, Math.min(100, Math.round((Number(wake.level) || 0) * 100)))
        fillEl.style.width = `${pct}%`
      }
    }
  }

  async function installWake(on) {
    wakeBusy = true
    showWakeState(lastWake, on)
    const next = await attempt(api.wakeInstall())
    wakeBusy = false
    if (next) onSaved(next)
    else showWakeState(lastWake)
    return Boolean(next)
  }

  function eventToAccelerator(event) {
    // Linux 的系統不收 Super，硬設會變成單獨那顆鍵被搶走
    if (IS_LINUX && event.metaKey) return ''
    const mods = []
    if (IS_MAC) {
      if (event.ctrlKey) mods.push('Control')
      if (event.metaKey) mods.push('Command')
    } else if (event.ctrlKey || event.metaKey) mods.push('CommandOrControl')
    if (event.altKey) mods.push('Alt')
    if (event.shiftKey) mods.push('Shift')
    const code = event.code || ''
    let main = ''
    if (/^Key([A-Z])$/.test(code)) main = code.slice(3)
    else if (/^Digit([0-9])$/.test(code)) main = code.slice(5)
    else if (/^F([1-9]|1[0-2])$/.test(code)) main = code
    else if (code === 'Space') main = 'Space'
    else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(code)) main = code.replace('Arrow', '')
    else if (['Backquote', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash'].includes(code)) {
      const map = { Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/' }
      main = map[code]
    }
    if (!main) return ''
    if (!mods.length && !/^F\d+$/.test(main)) return ''
    return [...mods, main].join('+')
  }

  function stopHotkeyRecord() {
    if (!recordingHotkey) return
    recordingHotkey = false
    void attempt(api.recordHotkey(false))
    window.removeEventListener('keydown', onHotkeyKeyDown, true)
    window.removeEventListener('blur', stopHotkeyRecord)
    const btn = $('axonHotkeyBtn')
    btn.classList.remove('is-recording')
    btn.textContent = formatHotkey(currentHotkey)
  }

  function onHotkeyKeyDown(event) {
    if (!recordingHotkey) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') { stopHotkeyRecord(); return }
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return
    const acc = eventToAccelerator(event)
    if (!acc) { showToast(`請搭配 ${IS_MAC ? '⌘、⌃、⌥ 或 ⇧' : 'Ctrl、Alt 或 Shift'} 加上字母／數字／空白鍵（或單按 F1–F12）`, 'error'); return }
    finishHotkeyRecord(acc)
  }

  function finishHotkeyRecord(acc) {
    if (!recordingHotkey) return
    stopHotkeyRecord()
    void save({ overlayHotkey: acc }).then((ok) => {
      if (ok) showToast(`已設定懸浮視窗快捷鍵：${formatHotkey(acc)}`)
    })
  }

  for (const tab of tabs) tab.addEventListener('click', () => setTab(tab.dataset.tab))
  bindTablistKeys(view.querySelector('.axon-set-tabs'))
  $('axonOpenOverlay').addEventListener('click', () => void attempt(api.openOverlay('type')))
  $('axonGazeEnabled')?.addEventListener('change', async () => {
    // 鏡頭開不起來時再按一次是「重試」，不是關掉
    const on = $('axonGazeEnabled').checked || lastGaze?.state === 'error'
    gazeBusy = true
    await save({ gazeEnabled: on })
    gazeBusy = false
    showGazeState(lastGaze)
  })
  $('axonGazeCamera')?.addEventListener('change', () => {
    void save({ gazeCamera: $('axonGazeCamera').value || '' })
  })
  $('axonGazeCalibrate')?.addEventListener('click', async () => {
    if (gazeCalibrating) {
      await attempt(api.gazeCancelCalibration())
      return
    }
    gazeCalibrating = true
    const next = await attempt(api.gazeCalibrate())
    gazeCalibrating = false
    if (next) {
      onSaved(next)
      showToast('多螢幕快速校準已完成')
    } else showGazeState(lastGaze)
  })
  $('axonGazeClearCal')?.addEventListener('click', async () => {
    const next = await attempt(api.gazeClearCalibration())
    if (next) {
      onSaved(next)
      showToast('已清除校準資料，恢復為自動幾何模式')
    }
  })
  $('axonTestGlow').addEventListener('click', () => void attempt(api.testGlow()))
  $('axonScreenGlow').addEventListener('change', () => void save({ screenGlow: $('axonScreenGlow').checked }))
  $('axonRemindVoice')?.addEventListener('change', () => void save({ remindVoice: $('axonRemindVoice').checked }))
  $('axonWakeEnabled')?.addEventListener('change', async () => {
    const on = $('axonWakeEnabled').checked
    if (on && !$('axonWakeInstall').hidden && !await installWake(true)) return
    if (!await save({ wakeWordEnabled: on })) showWakeState(lastWake)
  })
  $('axonWakeInstall')?.addEventListener('click', async () => {
    if (await installWake($('axonWakeEnabled').checked)) showToast('本機喚醒詞模型已就緒')
  })
  $('axonWakeRemove')?.addEventListener('click', async () => {
    const next = await attempt(api.wakeRemove())
    if (next) { onSaved(next); showToast('已移除本機喚醒詞模型') }
  })
  $('axonWakePhrase')?.addEventListener('change', () => {
    const val = $('axonWakePhrase').value.trim() || 'Hey Axon'
    $('axonWakePhrase').value = val
    void save({ wakeWordPhrase: val })
  })
  $('axonWakeDevice')?.addEventListener('change', () => {
    void save({ wakeWordDevice: $('axonWakeDevice').value || '' })
  })
  $('axonHotkeyBtn').addEventListener('click', () => {
    if (recordingHotkey) { stopHotkeyRecord(); return }
    recordingHotkey = true
    void attempt(api.recordHotkey(true))
    const btn = $('axonHotkeyBtn')
    btn.classList.add('is-recording')
    btn.textContent = '請按下想要的組合鍵…（Esc 取消）'
    window.addEventListener('keydown', onHotkeyKeyDown, true)
    window.addEventListener('blur', stopHotkeyRecord, { once: true })
  })
  $('axonHotkeyClear').addEventListener('click', () => {
    stopHotkeyRecord()
    void save({ overlayHotkey: '' }).then((ok) => { if (ok) showToast('已關閉懸浮視窗快捷鍵') })
  })
  $('axonMemory').addEventListener('input', updateCounter)
  $('axonMemory').addEventListener('change', () => void saveMemory())
  $('axonMemoryFile').addEventListener('click', async () => { if (await saveMemory()) void attempt(api.openPlace('memory')) })
  $('axonRecords').addEventListener('click', () => void attempt(api.openPlace('records')))
  $('axonGoModelSettings').addEventListener('click', () => openSettingsPage('cloud'))
  $('axonVoiceModel').addEventListener('change', () => void save({ voiceModel: $('axonVoiceModel').value }))
  $('axonVoiceName').addEventListener('change', () => { stopVoicePreview(); void save({ voiceName: $('axonVoiceName').value }) })
  $('axonVoicePreview').addEventListener('click', toggleVoicePreview)
  $('axonImageModel').addEventListener('change', () => void save({ imageModel: $('axonImageModel').value }))
  $('axonMcpFilter').addEventListener('input', renderMcp)
  $('axonSkillsFilter').addEventListener('input', renderSkills)
  $('axonSkillsAllOn').addEventListener('click', () => {
    skillRows = skillRows.map((row) => ({ ...row, on: true }))
    updateTabCounts()
    renderSkills()
    void save({ offSkills: [] })
  })
  $('axonSkillsAllOff').addEventListener('click', () => {
    skillRows = skillRows.map((row) => ({ ...row, on: false }))
    updateTabCounts()
    renderSkills()
    void save({ offSkills: skillRows.map((row) => row.name) })
  })
  for (const [name, id] of KEYS) {
    $(id).addEventListener('change', () => { if ($(id).value.trim()) void saveKey(name, id, $(id).value.trim()) })
    $(`${id}Clear`).addEventListener('click', () => { void saveKey(name, id, ''); $(id).focus() })
  }

  setTab(activeTab)

  async function load(state) {
    const { keys } = state.settings
    const data = await attempt(api.resources())
    if (!data) return false
    showMemory(data.memory)
    $('axonMemoryFile').textContent = data.memoryFile
    wakeDevices = Array.isArray(data.wakeDevices) ? data.wakeDevices : []
    gazeCameras = Array.isArray(data.gazeCameras) ? data.gazeCameras : []
    showExtraModels(state)
    showOverlaySettings(state.settings, state.wake, state.gaze)
    mcpRows = data.mcp
    skillRows = data.skills
    updateTabCounts()
    renderMcp()
    renderSkills()
    for (const [name, id] of KEYS) showKey(id, keys[name])
    return true
  }

  /** 正在設定頁時 Axon 剛好記了新的：還沒動過那一格就換成最新的 */
  const onMemory = (text) => { if (!view.hidden && $('axonMemory').value.trim() === memory.trim()) showMemory(text) }

  return {
    load,
    flush: async () => { stopHotkeyRecord(); stopVoicePreview(); return saveMemory() },
    showPlatformNotes,
    syncState: (state) => { showExtraModels(state); showOverlaySettings(state.settings, state.wake, state.gaze) },
    onWake: (wake) => showWakeState(wake),
    onGaze: (gaze) => showGazeState(gaze),
    onHotkey: finishHotkeyRecord,
    onMemory
  }
}
