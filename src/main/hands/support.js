'use strict'

/** 手勢滑鼠能不能用：這台電腦支不支援、系統准不准、出錯怎麼跟使用者說、要去哪裡打開權限。 */

const { shell, systemPreferences } = require('electron')
const { isWayland } = require('../axon/capture')
const { resolveProbeExe } = require('../native-probe')
const { isDarwin, isLinux } = require('../platform')
const { PRIVACY_PANES } = require('../platform/darwin')
const { CAMERA_PROBLEMS, cameraAllowed, studioExe } = require('../studio/camera')
const { fail } = require('../user-error')

const WAYLAND = 'Wayland 桌面不讓程式控制滑鼠，請登出後在登入畫面改選 X11（Xorg）。'
const PROBLEMS = Object.freeze({
  ...CAMERA_PROBLEMS,
  NO_FRAMES: '鏡頭一直沒有畫面，請重新接好，或改選其他鏡頭。',
  NO_ACCESS: '還不能控制滑鼠，請到「系統設定 › 隱私權與安全性 › 輔助使用」打開 AxonDeck，再試一次。',
  WAYLAND,
  VISION_FAILED: '手部辨識開不起來，請再試一次。',
  POINTER_FAILED: '控制滑鼠的元件開不起來，請再試一次。',
  MODEL_FAILED: '手部辨識模型下載失敗，請檢查網路再打開一次。',
  STOPPED: '已連按兩下 Esc 停止。'
})

/** 有得直接打開的系統設定頁；Linux 沒有這種頁面 */
const SETTINGS = isDarwin
  ? { CAMERA_DENIED: PRIVACY_PANES.camera, NO_ACCESS: PRIVACY_PANES.accessibility }
  : isLinux ? {} : { CAMERA_DENIED: 'ms-settings:privacy-webcam' }

/** 認不得的代碼一律當成辨識那一段壞了 */
const problemOf = (code) => {
  const known = Object.hasOwn(PROBLEMS, code) ? code : 'VISION_FAILED'
  return { code: known, message: PROBLEMS[known], settings: Object.hasOwn(SETTINGS, known) }
}
const problemError = (code) => fail(code, PROBLEMS[code])

/** @returns {string} 這台電腦為什麼不能用；能用回空字串 */
function unsupportedReason() {
  if (isWayland()) return WAYLAND
  return studioExe() && resolveProbeExe() ? '' : '這個版本沒有附手部辨識元件。'
}

/** 權限先問清楚，不要下載完模型才說不行 */
async function checkAccess() {
  // 第一次由系統跳出詢問，並把 AxonDeck 放進清單；另外兩個平台送滑鼠訊號不用權限
  if (isDarwin && !systemPreferences.isTrustedAccessibilityClient(true)) throw problemError('NO_ACCESS')
  if (!await cameraAllowed()) throw problemError('CAMERA_DENIED')
}

/** @param {string} code 只能開上面列的那幾頁 */
async function openSettings(code) {
  if (Object.hasOwn(SETTINGS, code)) await shell.openExternal(SETTINGS[code])
}

module.exports = { problemOf, problemError, unsupportedReason, checkAccess, openSettings }
