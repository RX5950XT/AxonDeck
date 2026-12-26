'use strict'

/**
 * workspace:* IPC。比照 `terminal/ipc.js`：只有主視窗能呼叫，回傳一律 { ok, data } / { ok, error }。
 *
 * 每個對外方法都要在這裡**逐一列舉**——service 加了方法但這裡漏一行，renderer 只會拿到
 * 通用錯誤訊息，完全查不出原因（AGY 與系統監控各踩過一次，CLAUDE.md 有記）。
 *
 * 「加入專案」的資料夾路徑由系統對話框給，或由 OS 的拖放給（preload 的 webUtils.getPathForFile，
 * renderer 不能自己組路徑字串）。拖放那筆在 main 端仍走 `store.create` 的全套驗證。
 */
const { makeInvoke } = require('../ipc-invoke')

function registerWorkspaceIpc({ ipcMain, service, isMainSender, dialog, getWindow }) {
  const invoke = makeInvoke({
    isMainSender,
    forbidden: '僅主視窗可操作工作區',
    code: 'WORKSPACE_ERROR',
    message: '工作區操作失敗'
  })

  // ── 專案 ──
  ipcMain.handle('workspace:listProjects', (event) => (
    invoke(event, () => service.listProjects())
  ))
  ipcMain.handle('workspace:addProject', (event) => invoke(event, async () => {
    const win = getWindow(event)
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      title: '選擇專案資料夾',
      properties: ['openDirectory']
    })
    if (result.canceled || !result.filePaths[0]) return null
    return service.addProject({ path: result.filePaths[0] })
  }))
  ipcMain.handle('workspace:addDropped', (event, paths) => (
    invoke(event, () => service.addDropped(paths))
  ))
  ipcMain.handle('workspace:renameProject', (event, id, name) => (
    invoke(event, () => service.renameProject(id, name))
  ))
  ipcMain.handle('workspace:removeProject', (event, id) => (
    invoke(event, () => service.removeProject(id))
  ))
  ipcMain.handle('workspace:reorderProjects', (event, ids) => (
    invoke(event, () => service.reorderProjects(ids))
  ))
  ipcMain.handle('workspace:listFolders', (event) => invoke(event, () => service.listFolders()))
  ipcMain.handle('workspace:createFolder', (event, name) => invoke(event, () => service.createFolder(name)))
  ipcMain.handle('workspace:updateFolder', (event, id, patch) => invoke(event, () => service.updateFolder(id, patch)))
  ipcMain.handle('workspace:removeFolder', (event, id) => invoke(event, () => service.removeFolder(id)))
  ipcMain.handle('workspace:reorderFolders', (event, ids) => invoke(event, () => service.reorderFolders(ids)))

  // ── 檔案 ──
  ipcMain.handle('workspace:listDir', (event, id, relPath) => (
    invoke(event, () => service.listDir(id, relPath))
  ))
  ipcMain.handle('workspace:readFile', (event, id, relPath) => (
    invoke(event, () => service.readFile(id, relPath))
  ))
  ipcMain.handle('workspace:bigOpen', (event, id, relPath) => invoke(event, () => service.bigOpen(id, relPath)))
  ipcMain.handle('workspace:bigRows', (event, id, relPath, start, count) => invoke(event, () => service.bigRows(id, relPath, start, count)))
  ipcMain.handle('workspace:bigLine', (event, id, relPath, line) => invoke(event, () => service.bigLine(id, relPath, line)))
  ipcMain.handle('workspace:bigFind', (event, id, relPath, query, afterRow, matchCase) => invoke(event, () => service.bigFind(id, relPath, query, afterRow, matchCase)))
  ipcMain.handle('workspace:previewHtml', (event, id, relPath, content) => (
    invoke(event, () => service.previewHtml(id, relPath, content))
  ))
  ipcMain.handle('workspace:convertOffice', (event, id, relPath, target) => (
    invoke(event, () => service.convertOffice(id, relPath, target))
  ))
  ipcMain.handle('workspace:writeFile', (event, id, relPath, content, expectedMtimeMs) => (
    invoke(event, () => service.writeFile(id, relPath, content, expectedMtimeMs))
  ))
  ipcMain.handle('workspace:createEntry', (event, id, relDir, name, dir) => (
    invoke(event, () => service.createEntry(id, relDir, name, dir))
  ))
  ipcMain.handle('workspace:moveEntry', (event, id, fromRel, toRelDir) => (
    invoke(event, () => service.moveEntry(id, fromRel, toRelDir))
  ))
  ipcMain.handle('workspace:pasteClipboard', (event, id, relDir, systemPaths) => (
    invoke(event, () => service.pasteClipboard(id, relDir, systemPaths))
  ))
  ipcMain.handle('workspace:triggerPaste', (event) => invoke(event, () => service.triggerPaste(event.sender)))
  ipcMain.handle('workspace:importDropped', (event, id, relDir, paths) => (
    invoke(event, () => service.importDropped(id, relDir, paths))
  ))
  ipcMain.handle('workspace:renameEntry', (event, id, relPath, name) => (
    invoke(event, () => service.renameEntry(id, relPath, name))
  ))
  ipcMain.handle('workspace:removeEntry', (event, id, relPath) => (
    invoke(event, () => service.removeEntry(id, relPath))
  ))
  ipcMain.handle('workspace:search', (event, id, query, caseSensitive, mode) => (
    invoke(event, () => service.searchFiles(id, query, caseSensitive, mode))
  ))
  ipcMain.handle('workspace:listFiles', (event, id) => (
    invoke(event, () => service.listFiles(id))
  ))
  ipcMain.handle('workspace:listPorts', (event) => (
    invoke(event, () => service.listPorts())
  ))
  ipcMain.handle('workspace:reveal', (event, id, relPath) => (
    invoke(event, () => service.reveal(id, relPath))
  ))

  ipcMain.handle('workspace:openEntry', (event, id, relPath) => (
    invoke(event, () => service.openEntry(id, relPath))
  ))
  ipcMain.handle('workspace:scriptCommand', (event, id, relPath, terminalId) => (
    invoke(event, () => service.scriptCommand(id, relPath, terminalId))
  ))

  ipcMain.handle('workspace:openExternal', (event, url) => (
    invoke(event, () => service.openExternal(url))
  ))

  ipcMain.handle('workspace:saveTabsState', (event, id, tabsState) => (
    invoke(event, () => service.saveTabsState(id, tabsState))
  ))
  ipcMain.handle('workspace:getTabsState', (event, id) => (
    invoke(event, () => service.getTabsState(id))
  ))
  ipcMain.handle('workspace:getFileMtime', (event, id, relPath) => (
    invoke(event, () => service.getFileMtime(id, relPath))
  ))

  // ── Git ──
  ipcMain.handle('workspace:gitStatus', (event, id) => (
    invoke(event, () => service.gitStatus(id))
  ))
  ipcMain.handle('workspace:gitLog', (event, id) => (
    invoke(event, () => service.gitLog(id))
  ))
  ipcMain.handle('workspace:gitStage', (event, id, relPath) => (
    invoke(event, () => service.gitStage(id, relPath))
  ))
  ipcMain.handle('workspace:gitUnstage', (event, id, relPath) => (
    invoke(event, () => service.gitUnstage(id, relPath))
  ))
  ipcMain.handle('workspace:gitStageAll', (event, id) => (
    invoke(event, () => service.gitStageAll(id))
  ))
  ipcMain.handle('workspace:gitDiscard', (event, id, relPath) => (
    invoke(event, () => service.gitDiscard(id, relPath))
  ))
  ipcMain.handle('workspace:gitCommit', (event, id, message, stageAll) => (
    invoke(event, () => service.gitCommit(id, message, stageAll))
  ))
  ipcMain.handle('workspace:gitPush', (event, id) => (
    invoke(event, () => service.gitPush(id))
  ))
  ipcMain.handle('workspace:gitPull', (event, id) => (
    invoke(event, () => service.gitPull(id))
  ))
  ipcMain.handle('workspace:worktreeList', (event, id) => invoke(event, () => service.worktreeList(id)))
  ipcMain.handle('workspace:worktreeOverview', (event, id) => (
    invoke(event, () => service.worktreeOverview(id))
  ))
  ipcMain.handle('workspace:worktreeFileVersions', (event, id, relPath, leftTree, rightTree) => (
    invoke(event, () => service.worktreeFileVersions(id, relPath, leftTree, rightTree))
  ))
  ipcMain.handle('workspace:worktreeAdd', (event, id, name, base) => (
    invoke(event, () => service.worktreeAdd(id, name, base))
  ))
  ipcMain.handle('workspace:worktreeAdopt', (event, id, treePath) => (
    invoke(event, () => service.worktreeAdopt(id, treePath))
  ))
  ipcMain.handle('workspace:worktreeCheck', (event, id, treePath) => (
    invoke(event, () => service.worktreeCheck(id, treePath))
  ))
  ipcMain.handle('workspace:worktreeRemove', (event, id, treePath) => (
    invoke(event, () => service.worktreeRemove(id, treePath))
  ))
  ipcMain.handle('workspace:setSetupScript', (event, id, relPath) => (
    invoke(event, () => service.setSetupScript(id, relPath))
  ))
  ipcMain.handle('workspace:worktreeSetupCommand', (event, id, terminalId) => (
    invoke(event, () => service.worktreeSetupCommand(id, terminalId))
  ))
  ipcMain.handle('workspace:gitBranches', (event, id) => (
    invoke(event, () => service.gitBranches(id))
  ))
  ipcMain.handle('workspace:gitCompareBranch', (event, id, ref) => (
    invoke(event, () => service.gitCompareBranch(id, ref))
  ))
  ipcMain.handle('workspace:gitFileVersionsAgainst', (event, id, relPath, ref) => (
    invoke(event, () => service.gitFileVersionsAgainst(id, relPath, ref))
  ))
  ipcMain.handle('workspace:gitFileVersionsInCommit', (event, id, relPath, hash) => (
    invoke(event, () => service.gitFileVersionsInCommit(id, relPath, hash))
  ))
  ipcMain.handle('workspace:gitFileVersions', (event, id, relPath, staged) => (
    invoke(event, () => service.gitFileVersions(id, relPath, staged))
  ))
  ipcMain.handle('workspace:gitDiff', (event, id, relPath, staged) => (
    invoke(event, () => service.gitDiff(id, relPath, staged))
  ))

  // ── AI 對話記錄 ──
  ipcMain.handle('workspace:agentSessions', (event, id) => (
    invoke(event, () => service.agentSessions(id))
  ))
  ipcMain.handle('workspace:agentSessionDetail', (event, id, agent, sessionId, cursor) => (
    invoke(event, () => service.agentSessionDetail(id, agent, sessionId, cursor))
  ))
  ipcMain.handle('workspace:agentResume', (event, id, agent, sessionId) => (
    invoke(event, () => service.agentResume(id, agent, sessionId))
  ))

  // ── 資料夾監看（別人改了檔案，畫面自己更新）──
  ipcMain.handle('workspace:watch', (event, id) => invoke(event, () => (
    service.watchProject(id, (payload) => {
      if (!event.sender.isDestroyed()) event.sender.send('workspace:changed', payload)
    })
  )))
  ipcMain.handle('workspace:unwatch', (event) => (
    invoke(event, () => service.unwatchProject())
  ))
}

module.exports = { registerWorkspaceIpc }
