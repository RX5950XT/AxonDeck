/**
 * 讓全域 fetch 改用 npm 的 undici 連線層。
 *
 * Electron 43 內建 Node 24.21 帶的 undici 7.29.1 有 bug：回應是 `Connection: close`、
 * 讀取端慢一步（背壓暫停）時對方剛好關線，`Parser.finish` 的 `assert(!this.paused)`
 * 會在 socket 事件裡丟出，變成主程序未捕捉例外、跳錯誤對話框。7.30 起改成先把剩下的
 * 資料讀完再收尾。內建 fetch 透過全域 dispatcher 送請求，換掉 dispatcher 就吃到修正。
 * Electron 內建的 undici 升到 7.30 以上後可以拿掉這支和 package.json 的 undici。
 */
const { Agent, setGlobalDispatcher } = require('undici')

setGlobalDispatcher(new Agent())
