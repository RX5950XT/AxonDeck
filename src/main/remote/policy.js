'use strict'

/**
 * 手機可以叫哪些功能、收得到哪些事件。沒列出來的一律不行：
 * 手機掉了也只到這裡為止，金鑰、對話框、刪檔、付款這些留在電腦上做。
 */

const list = (prefix, names) => names.split(/\s+/).filter(Boolean).map((name) => `${prefix}:${name}`)

const CHANNELS = new Set([
  ...list('terminal', 'catalog list conversation context create rename delete write kill'),
  ...list('workspace', `listProjects addDropped renameProject removeProject reorderProjects
    listFolders createFolder updateFolder removeFolder reorderFolders
    listDir readFile listFiles search agentSessions agentSessionDetail
    gitStatus gitLog gitDiff gitBranches gitStage gitUnstage gitStageAll gitCommit gitPush gitPull`),
  ...list('explorer', 'bootstrap listDir listDrives createEntry'),
  ...list('axon', `state open send stop answer createChannel updateChannel removeChannel createCategory renameCategory
    removeCategory toggleBookmark removeBookmark image cancelSchedule tuneSchedule configure resources saveMemory`),
  ...list('usage', 'load sync claudeSwitch saveSettings redeemReset'),
  ...list('codeusage', 'stats sync'),
  ...list('ccswitch', `claudeSource activateClaude saveClaudeModels testClaudeModels mcpHomes listMcp toggleMcp
    skillHomes listSkills readSkill setSkillEnabled memoryFiles readMemory writeMemory
    listAgents readAgent setAgentEnabled listPlugins readPlugin setPluginEnabled listLoaded readLoaded
    openCodeConfig setOpenCodeProviderEnabled setOpenCodeModel`),
  ...list('chat', 'scanModels')
])

/** 轉給每一支手機的事件。終端機畫面（`terminal:data`）量大，只給正在看那一格的手機（見 `index.js`） */
const EVENTS = new Set([
  ...list('terminal', 'status session agent created'),
  ...list('axon', 'event'),
  ...list('workspace', 'projectsChanged')
])

module.exports = { CHANNELS, EVENTS }
