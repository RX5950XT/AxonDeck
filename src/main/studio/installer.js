'use strict'

/**
 * 兩個要系統管理員同意一次的東西：
 *  - 虛擬麥克風：VB-CABLE（VB-Audio 的捐贈軟體，不是開源）。Windows 的虛擬麥克風一定要有簽章的
 *    核心驅動，目前沒有「開源又有簽章、聲音真的會接過去」的選擇；官方授權允許代為下載與靜默安裝。
 *  - 虛擬鏡頭：自己的 DLL 註冊到系統（Windows 11 內建機制，不是驅動）。
 *
 * 下載網址是固定常數，執行前先驗 Authenticode 簽章（做法同 sysmon/pawnio.js）。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, execFile } = require('child_process')
const { downloadFile } = require('../hfmodels/download')
const { verifySignature, runPowerShell } = require('../sysmon/pawnio')
const { removeTreeSync } = require('../safe-rm')
const { fail } = require('../user-error')

const CABLE_PAGE = 'https://www.vb-cable.com/'
const CABLE_URL = 'https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip'
const CABLE_SIGNER = 'BUREL VINCENT'
const CABLE_SETUP = 'VBCABLE_Setup_x64.exe'
const CABLE_MAX_BYTES = 16 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 120_000
const INSTALL_TIMEOUT_MS = 180_000

const quote = (text) => `'${text.replace(/['\u2018-\u201b]/g, '$&$&')}'`

/** 跳一次 UAC 執行，等它結束。@returns {Promise<number>} 使用者按「否」也是非 0 */
async function runElevated(file, args) {
  const list = args.map(quote).join(',')
  const { code } = await runPowerShell(['-ExecutionPolicy', 'Bypass', '-Command',
    `$p = Start-Process -FilePath ${quote(file)} -ArgumentList ${list} -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode`
  ], INSTALL_TIMEOUT_MS, spawn)
  return code
}

function unzip(zip, dest) {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  return new Promise((resolve, reject) => {
    execFile(tar, ['-xf', zip, '-C', dest], { windowsHide: true }, (error) => {
      if (error) reject(fail('CABLE_BAD_SETUP', '下載到的安裝檔打不開，請再試一次。'))
      else resolve()
    })
  })
}

/** 裝虛擬音源線時 Windows 會順手把它設成預設喇叭；這支在安裝前記住、安裝後還原 */
function guardDefaults(exe) {
  const child = spawn(exe, ['guard-defaults'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin.on('error', () => {})
  const closed = new Promise((resolve) => { child.once('exit', resolve); child.once('error', resolve) })
  const ready = new Promise((resolve) => { child.stdout.once('data', resolve) })
  return {
    ready: Promise.race([ready, closed]),
    finish() { child.stdin.end(); return closed }
  }
}

async function downloadCable(dir) {
  const zip = path.join(dir, 'cable.zip')
  try {
    await downloadFile({ url: CABLE_URL, dest: zip, maxBytes: CABLE_MAX_BYTES, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  } catch {
    throw fail('CABLE_DOWNLOAD_FAILED', '下載 VB-CABLE 失敗，請檢查網路後再試一次。')
  }
  const folder = path.join(dir, 'setup')
  fs.mkdirSync(folder)
  await unzip(zip, folder)
  const setup = path.join(folder, CABLE_SETUP)
  if (!fs.existsSync(setup) || !await verifySignature(setup, spawn, CABLE_SIGNER)) {
    throw fail('CABLE_BAD_SIGNATURE', 'VB-CABLE 安裝檔的簽章不符，已中止安裝。')
  }
  return setup
}

/** @returns {Promise<number>} 安裝程式的結束代碼；有沒有真的裝好由呼叫端看裝置清單 */
async function installCable(exe) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axondeck-cable-'))
  try {
    const setup = await downloadCable(dir)
    const guard = guardDefaults(exe)
    await guard.ready
    const code = await runElevated(setup, ['-i', '-h'])
    await guard.finish()
    return code
  } finally {
    removeTreeSync(dir)
  }
}

async function installCamera(exe) {
  if (await runElevated(exe, ['install-vcam']) !== 0) {
    throw fail('VCAM_DECLINED', '虛擬鏡頭沒有裝成功。安裝時要在 Windows 跳出的視窗按「是」。')
  }
}

async function uninstallCamera(exe) {
  if (await runElevated(exe, ['uninstall-vcam']) !== 0) {
    throw fail('VCAM_DECLINED', '虛擬鏡頭沒有移除。請在 Windows 跳出的視窗按「是」。')
  }
}

module.exports = { installCable, installCamera, uninstallCamera, CABLE_PAGE }
