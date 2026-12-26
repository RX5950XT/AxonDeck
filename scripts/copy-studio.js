/**
 * `npm run build:studio`（Windows）／`build:studio:linux`／`build:studio:mac` 的第二步：把影音引擎放到 resources/studio/
 * （打包時由各平台的 extraResources 帶進 resources/studio/，見 src/main/studio/）。
 * Windows 有引擎＋虛擬鏡頭 DLL；Linux 只有引擎（麥克風＋喚醒詞）；macOS 的引擎只有喚醒詞與列麥克風。
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const CRATE = path.join(ROOT, 'native', 'axondeck-studio')
const RELEASE = path.join(CRATE, 'target', 'release')
const dir = path.join(ROOT, 'resources', 'studio')

const FILES = process.platform === 'win32'
  ? [
      [path.join(RELEASE, 'axondeck-studio.exe'), 'axondeck-studio.exe'],
      [path.join(RELEASE, 'axondeck_vcam.dll'), 'axondeck_vcam.dll'],
      [path.join(CRATE, 'vcam', 'LICENSE-CamLights.txt'), 'LICENSE-CamLights.txt']
    ]
  : [[path.join(RELEASE, 'axondeck-studio'), 'axondeck-studio']]

fs.mkdirSync(dir, { recursive: true })
for (const [from, name] of FILES) {
  const to = path.join(dir, name)
  fs.copyFileSync(from, to)
  // copyFileSync 不保證留住執行權限；main 找引擎時會檢查 X_OK
  if (process.platform !== 'win32') fs.chmodSync(to, 0o755)
  console.log(`[build:studio] resources/studio/${name}（${fs.statSync(from).size} bytes）`)
}
