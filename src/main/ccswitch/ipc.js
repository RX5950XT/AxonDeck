'use strict'

/**
 * ccswitch:* IPC。比照 `terminal/ipc.js`／`agy/ipc.js`：只有主視窗能呼叫，
 * 回傳一律 `{ ok, data }` / `{ ok, error }`。
 *
 * 每個對外方法都要在這裡**逐一列舉**——service 加了方法但這裡漏一行，renderer 只會拿到
 * 通用錯誤訊息，完全查不出原因（`agy.test` 上線時踩過）。
 *
 * 錯誤訊息走 `userMessage` 白名單：只有我們自己建構、內容固定的錯誤才准原樣送出去。
 * 檔案系統的錯誤字串會夾帶完整路徑，一律收斂成通用訊息。
 */
const { makeInvoke } = require('../ipc-invoke')

function registerCcSwitchIpc({ ipcMain, service, isMainSender }) {
  const invoke = makeInvoke({
    isMainSender,
    forbidden: '僅主視窗可操作',
    code: 'CCSWITCH_ERROR',
    message: 'Claude Code 設定操作失敗'
  })

  ipcMain.handle('ccswitch:catalog', (event) => invoke(event, () => service.catalog()))

  ipcMain.handle('ccswitch:listProviders', (event) => (
    invoke(event, () => service.listProviders())
  ))
  ipcMain.handle('ccswitch:createProvider', (event, req) => (
    invoke(event, () => service.createProvider(req))
  ))
  ipcMain.handle('ccswitch:updateProvider', (event, id, patch) => (
    invoke(event, () => service.updateProvider(id, patch))
  ))
  ipcMain.handle('ccswitch:deleteProvider', (event, id) => (
    invoke(event, () => service.deleteProvider(id))
  ))
  ipcMain.handle('ccswitch:reorderProviders', (event, ids) => (
    invoke(event, () => service.reorderProviders(ids))
  ))
  ipcMain.handle('ccswitch:activateProvider', (event, id) => (
    invoke(event, () => service.activateProvider(id))
  ))
  ipcMain.handle('ccswitch:testProvider', (event, id) => (
    invoke(event, () => service.testProvider(id))
  ))
  // 回 `{ ok, models }`／`{ ok: false, code, error }`（掃描失敗不是 throw，是值）
  ipcMain.handle('ccswitch:scanModels', (event, id) => (
    invoke(event, () => service.scanProviderModels(id))
  ))

  ipcMain.handle('ccswitch:gatewayStatus', (event) => (
    invoke(event, () => service.gatewayStatus())
  ))

  ipcMain.handle('ccswitch:mcpHomes', (event) => invoke(event, () => service.mcpHomesList()))

  ipcMain.handle('ccswitch:listMcp', (event, home) => invoke(event, () => service.listMcp(home)))
  ipcMain.handle('ccswitch:testMcp', (event, req) => (
    invoke(event, () => require('./mcp-check').check(req, home => service.listMcp(home)))
  ))
  ipcMain.handle('ccswitch:saveMcp', (event, home, id, spec, enabled) => (
    invoke(event, () => service.saveMcp(home, id, spec, enabled))
  ))
  ipcMain.handle('ccswitch:toggleMcp', (event, home, id, enabled) => (
    invoke(event, () => service.toggleMcp(home, id, enabled))
  ))
  ipcMain.handle('ccswitch:deleteMcp', (event, home, id) => (
    invoke(event, () => service.deleteMcp(home, id))
  ))

  ipcMain.handle('ccswitch:skillHomes', (event) => invoke(event, () => service.skillHomes()))
  ipcMain.handle('ccswitch:listSkills', (event, home) => (
    invoke(event, () => service.listSkills(home))
  ))
  ipcMain.handle('ccswitch:readSkill', (event, home, name) => (
    invoke(event, () => service.readSkill(home, name))
  ))
  ipcMain.handle('ccswitch:setSkillEnabled', (event, home, name, enabled) => (
    invoke(event, () => service.setSkillEnabled(home, name, enabled))
  ))
  ipcMain.handle('ccswitch:deleteSkill', (event, home, name, enabled) => (
    invoke(event, () => service.deleteSkill(home, name, enabled))
  ))
  ipcMain.handle('ccswitch:memoryFiles', (event, home) => (
    invoke(event, () => service.memoryFiles(home))
  ))
  ipcMain.handle('ccswitch:readMemory', (event, home, file) => (
    invoke(event, () => service.readMemory(home, file))
  ))
  ipcMain.handle('ccswitch:writeMemory', (event, home, file, content) => (
    invoke(event, () => service.writeMemory(home, file, content))
  ))
  ipcMain.handle('ccswitch:syncRules', (event, home, file, content) => (
    invoke(event, () => service.syncRules(home, file, content))
  ))
  ipcMain.handle('ccswitch:memoryBackupDir', (event) => invoke(event, () => service.memoryBackupDir()))

  ipcMain.handle('ccswitch:listAgents', (event, home) => (
    invoke(event, () => service.listAgents(home))
  ))
  ipcMain.handle('ccswitch:readAgent', (event, home, id) => (
    invoke(event, () => service.readAgent(home, id))
  ))
  ipcMain.handle('ccswitch:createAgent', (event, home, req) => (
    invoke(event, () => service.createAgent(home, req))
  ))
  ipcMain.handle('ccswitch:updateAgent', (event, home, id, content) => (
    invoke(event, () => service.updateAgent(home, id, content))
  ))
  ipcMain.handle('ccswitch:setAgentEnabled', (event, home, id, enabled) => (
    invoke(event, () => service.setAgentEnabled(home, id, enabled))
  ))
  ipcMain.handle('ccswitch:deleteAgent', (event, home, id) => (
    invoke(event, () => service.deleteAgent(home, id))
  ))

  ipcMain.handle('ccswitch:listPlugins', (event, home) => (
    invoke(event, () => service.listPlugins(home))
  ))
  ipcMain.handle('ccswitch:readPlugin', (event, home, id) => (
    invoke(event, () => service.readPlugin(home, id))
  ))
  ipcMain.handle('ccswitch:setPluginEnabled', (event, home, id, enabled) => (
    invoke(event, () => service.setPluginEnabled(home, id, enabled))
  ))
  ipcMain.handle('ccswitch:installPlugin', (event, home, spec) => (
    invoke(event, () => service.installPlugin(home, spec))
  ))
  ipcMain.handle('ccswitch:removePlugin', (event, home, id) => (
    invoke(event, () => service.removePlugin(home, id))
  ))
  ipcMain.handle('ccswitch:listLoaded', (event, home, kind) => (
    invoke(event, () => service.listLoaded(home, kind))
  ))
  ipcMain.handle('ccswitch:readLoaded', (event, home, kind, id) => (
    invoke(event, () => service.readLoaded(home, kind, id))
  ))

  ipcMain.handle('ccswitch:listAccounts', (event) => (
    invoke(event, () => service.listAccounts())
  ))
  ipcMain.handle('ccswitch:beginLogin', (event, providerKey) => (
    invoke(event, () => service.beginLogin(providerKey))
  ))
  ipcMain.handle('ccswitch:loginStatus', (event, providerKey) => (
    invoke(event, () => service.loginStatus(providerKey))
  ))
  ipcMain.handle('ccswitch:cancelLogin', (event, providerKey) => (
    invoke(event, () => service.cancelLogin(providerKey))
  ))
  ipcMain.handle('ccswitch:removeAccount', (event, accountId) => (
    invoke(event, () => service.removeAccount(accountId))
  ))

  ipcMain.handle('ccswitch:checkVersions', (event) => (
    invoke(event, () => service.checkVersions())
  ))
  ipcMain.handle('ccswitch:runCliTask', (event, key) => (
    invoke(event, () => service.runCliTask(key))
  ))
  ipcMain.handle('ccswitch:cliTaskStatus', (event, key) => (
    invoke(event, () => service.cliTaskStatus(key))
  ))
}

module.exports = { registerCcSwitchIpc }
