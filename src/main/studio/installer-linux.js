'use strict'

/**
 * Linux 的虛擬麥克風：引擎用 pactl 在 PulseAudio／PipeWire 建一組 null sink＋remap source，
 * 不用 root、不用驅動。音訊伺服器重開後會消失，功能開著時引擎會自己補建（見 mic/devices_pulse.rs）。
 */

const { execFile } = require('child_process')
const { fail } = require('../user-error')

const INSTALL_TIMEOUT_MS = 15_000

function installCable(exe) {
  return new Promise((resolve, reject) => {
    execFile(exe, ['install-cable'], { timeout: INSTALL_TIMEOUT_MS }, (error) => {
      if (error) reject(fail('CABLE_PULSE', '建不出虛擬麥克風。請確認系統的音訊是 PipeWire 或 PulseAudio，而且有裝 pactl（套件名稱 pulseaudio-utils）。'))
      else resolve()
    })
  })
}

module.exports = { installCable }
