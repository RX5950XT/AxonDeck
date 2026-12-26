'use strict'

/**
 * 收音與鏡頭頁用到的執行元件與模型：第一次開功能時才下載，不進安裝檔。
 * 網址、大小、SHA-256 全部寫死；renderer 只能說「下載哪一組」。
 *
 * ONNX Runtime：Windows 取自官方 PyPI 套件（一個 25 MB 的檔案就含 DirectML；NuGet 版的 DirectML 要另外抓 200 MB），
 * Linux 取官方 GitHub Release 的 CPU 版（Linux 只有麥克風降噪，用不到顯示卡）。
 */

const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const { downloadFile } = require('../hfmodels/download')
const { removeTreeSync } = require('../safe-rm')
const { fail } = require('../user-error')

const ORT_RELEASE = 'https://github.com/microsoft/onnxruntime/releases/download/v1.24.4'
const ORT_LINUX_FILES = [['lib/libonnxruntime.so.1.24.4', 'libonnxruntime.so'], ['LICENSE', 'LICENSE'], ['ThirdPartyNotices.txt', 'ThirdPartyNotices.txt']]
/** files：[壓縮檔裡 root 底下的路徑, 放進 runtime/ 的檔名]；sizes 用來判斷裝好了沒 */
const RUNTIMES = {
  'win32-x64': {
    file: 'runtime.zip',
    url: 'https://files.pythonhosted.org/packages/88/ea/33814eb0ec96775eda4c1d30b0d86e91d7d2cd0d84c66d3915aef0e06fa3/onnxruntime_directml-1.24.4-cp312-cp312-win_amd64.whl',
    bytes: 25111930,
    sha256: 'f2ecb68b7b7b259d2ef3112ae760149f9b5a1e7c0fbb73d539da6250a648a614',
    root: 'onnxruntime',
    files: [['capi/onnxruntime.dll', 'onnxruntime.dll'], ['capi/DirectML.dll', 'DirectML.dll'], ['LICENSE', 'LICENSE'], ['ThirdPartyNotices.txt', 'ThirdPartyNotices.txt']],
    sizes: { 'onnxruntime.dll': 21111832, 'DirectML.dll': 18527776 }
  },
  'linux-x64': {
    file: 'runtime.tgz',
    url: `${ORT_RELEASE}/onnxruntime-linux-x64-1.24.4.tgz`,
    bytes: 8155822,
    sha256: '3a211fbea252c1e66290658f1b735b772056149f28321e71c308942cdb54b747',
    root: 'onnxruntime-linux-x64-1.24.4',
    files: ORT_LINUX_FILES,
    sizes: { 'libonnxruntime.so': 22159232 }
  },
  'linux-arm64': {
    file: 'runtime.tgz',
    url: `${ORT_RELEASE}/onnxruntime-linux-aarch64-1.24.4.tgz`,
    bytes: 7181958,
    sha256: '866109a9248d057671a039b9d725be4bd86888e3754140e6701ec621be9d4d7e',
    root: 'onnxruntime-linux-aarch64-1.24.4',
    files: ORT_LINUX_FILES,
    sizes: { 'libonnxruntime.so': 18625376 }
  }
}
/** 不支援的平台是 null：ready() 一律 false，頁面也不會讓人按下載 */
const RUNTIME = RUNTIMES[`${process.platform}-${process.arch}`] || null

/** 官方只放壓縮檔：zip＝要解出的那一個檔案，與壓縮檔自己的大小、雜湊 */
const OPENMMLAB = 'https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk'
const MODELS = {
  denoise: {
    file: 'dpdfnet2_48khz_hr.onnx',
    url: 'https://huggingface.co/Ceva-IP/DPDFNet/resolve/main/onnx/dpdfnet2_48khz_hr.onnx',
    bytes: 10493337,
    sha256: '7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b'
  },
  matte: {
    file: 'rvm_mobilenetv3_fp16.onnx',
    url: 'https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp16.onnx',
    bytes: 7503483,
    sha256: '6a0d5ce6cc17702613be548559879b4521ed424cfe14ddc48d1acaa44d616f64'
  },
  matteLight: {
    file: 'selfie_landscape.onnx',
    url: 'https://huggingface.co/onnx-community/mediapipe_selfie_segmentation_landscape/resolve/main/onnx/model.onnx',
    bytes: 462338,
    sha256: '7a0adcfdb1715d3b0ff0f61486d8a181c33f4a208343a5abfccbc6540e872d24'
  },
  face: {
    file: 'yunet.onnx',
    url: 'https://huggingface.co/opencv/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx',
    bytes: 232589,
    sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'
  },
  /** Apache-2.0，出自 ai-forever/dynamic_gestures */
  handJudge: {
    file: 'hagrid_hand.onnx',
    url: 'https://raw.githubusercontent.com/ai-forever/dynamic_gestures/557a836bf82fce8d36494d0c17e95ca236f5611c/models/hand_detector.onnx',
    bytes: 1219959,
    sha256: 'a8ef73d466b61a8e8677be9c47008b217a11d1b265d95e36bf2521ff93329af6'
  },
  handDetect: {
    file: 'rtmdet_hand.onnx',
    url: `${OPENMMLAB}/rtmdet_nano_8xb32-300e_hand-267f9c8f.zip`,
    bytes: 4010667,
    zip: {
      member: '20230831/rtmdet_onnx/rtmdet_nano_8xb32-300e_hand-267f9c8f/end2end.onnx',
      bytes: 3840129,
      sha256: '9c0370a43c02b2fe42b4382aba7383d97cfa3ed35623b655cac4f0c25cfde402'
    }
  },
  handPose: {
    file: 'rtmpose_hand.onnx',
    url: `${OPENMMLAB}/rtmpose-m_simcc-hand5_pt-aic-coco_210e-256x256-74fb594_20230320.zip`,
    bytes: 55080248,
    zip: {
      member: '20230831/rtmpose_onnx/rtmpose-m_simcc-hand5_pt-aic-coco_210e-256x256-74fb594_20230320/end2end.onnx',
      bytes: 51270352,
      sha256: '45c9e1aa21b8fe33859973c49bce4647645d312e7a226e398a42f9137d44a56d'
    }
  }
}
/** hands＝手勢滑鼠（`src/main/hands/service.js`），gaze＝Axon 多螢幕扭頭跟隨，跟鏡頭共用同一份執行元件 */
const PACKS = { mic: ['denoise'], camera: ['matte', 'matteLight', 'face'], hands: ['handJudge', 'handDetect', 'handPose'], gaze: ['face'] }

function sizeOf(file) {
  try { return fs.statSync(file).size } catch { return 0 }
}

/** 只解出要用的檔案（Windows 內建的 bsdtar 解得了 zip；Linux 的 GNU tar 自己認得 gzip） */
function extract(zip, staging, members) {
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  return new Promise((resolve, reject) => {
    execFile(tar, ['-xf', zip, '-C', staging, ...members], { windowsHide: true }, (error) => {
      if (error) reject(fail('STUDIO_EXTRACT_FAILED', '執行元件解壓失敗，請再下載一次。'))
      else resolve()
    })
  })
}

/** @param {string} root `<userData>/studio` */
function createAssets(root) {
  const runtimeDir = path.join(root, 'runtime')
  const modelsDir = path.join(root, 'models')
  const modelPath = (key) => path.join(modelsDir, MODELS[key].file)

  const runtimeReady = () => Boolean(RUNTIME) && Object.entries(RUNTIME.sizes)
    .every(([name, bytes]) => sizeOf(path.join(runtimeDir, name)) === bytes)
  const missing = (kind) => [
    ...(runtimeReady() || !RUNTIME ? [] : [{ ...RUNTIME, dest: path.join(root, RUNTIME.file), runtime: true }]),
    ...PACKS[kind].filter((key) => sizeOf(modelPath(key)) !== MODELS[key].bytes)
      .map((key) => {
        const { zip, ...model } = MODELS[key]
        const dest = modelPath(key)
        return zip ? { url: model.url, ...zip, dest: `${dest}.zip`, target: dest } : { ...model, dest }
      })
  ]

  /** @param {[string, string][]} files [壓縮檔裡的路徑, 放到哪裡] */
  async function unpack(zip, files) {
    const staging = `${zip}-new`
    removeTreeSync(staging)
    fs.mkdirSync(staging, { recursive: true })
    try {
      await extract(zip, staging, files.map(([from]) => from))
      for (const [from, to] of files) {
        fs.mkdirSync(path.dirname(to), { recursive: true })
        fs.renameSync(path.join(staging, from), to)
      }
    } finally {
      removeTreeSync(staging)
      fs.rmSync(zip, { force: true })
    }
  }

  return {
    runtimeDir,
    modelsDir,
    modelPath,
    ready: (kind) => Boolean(RUNTIME) && missing(kind).length === 0,
    pendingBytes: (kind) => missing(kind).reduce((sum, item) => sum + item.bytes, 0),
    /** @param {'mic'|'camera'|'hands'} kind */
    async ensure(kind, { signal, onProgress }) {
      const items = missing(kind)
      const total = items.reduce((sum, item) => sum + item.bytes, 0)
      let done = 0
      for (const item of items) {
        await downloadFile({
          url: item.url, dest: item.dest, expectedBytes: item.bytes, sha256: item.sha256, signal,
          onProgress: ({ received }) => onProgress({ received: done + received, total })
        })
        if (item.runtime) await unpack(item.dest, RUNTIME.files.map(([from, to]) => [`${RUNTIME.root}/${from}`, path.join(runtimeDir, to)]))
        if (item.target) await unpack(item.dest, [[item.member, item.target]])
        done += item.bytes
      }
    }
  }
}

module.exports = { createAssets }
