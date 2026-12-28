import { showToast } from './app.js'
import { openInlineForm } from './inline-form.js'
import { showMenu } from './ws-menu.js'

export function defaultWorktreeName(date = new Date()) {
  const two = (value) => String(value).padStart(2, '0')
  return `wt-${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}`
}

export function watchWorktreeSetup(terminal, id, notify = showToast) {
  let started = false
  const stop = terminal.onStatus((event) => {
    if (event.id !== id) return
    if (event.state === 'running') started = true
    if (event.state !== 'exited' && !(started && event.state === 'idle' && event.exitCode !== null && event.exitCode !== undefined)) return
    stop()
    if (event.state === 'exited' || event.exitCode !== 0) {
      notify('初始化腳本執行失敗或終端機已關閉；工作樹已保留', 'error')
    }
  })
  return stop
}

function worktreeFields({ branch, presets, setupScript }) {
  return [
    { key: 'name', label: '名稱', value: defaultWorktreeName(), required: true, maxLength: 100, showLabel: true, hint: '同時是分支與資料夾的名稱' },
    { key: 'base', label: '從哪個分支', value: branch || 'HEAD', required: true, showLabel: true },
    { key: 'preset', label: '開哪個 AI', type: 'select', showLabel: true, options: [{ value: '', label: '不開' }, ...presets.map((item) => ({ value: item.key, label: item.label }))] },
    ...(setupScript ? [{ key: 'setup', label: `建好後執行 ${setupScript}`, type: 'checkbox', value: true }] : [])
  ]
}

function unwrap(result) {
  if (!result?.ok) throw new Error(result?.error?.message || '')
  return result.data
}

/** `formHost()`：工作樹那一段的內容區（順便展開），表單長在它最上面 */
export function createWorktreeFlow(options) {
  const context = { notify: showToast, ...options }
  return {
    add: () => addWorktree(context),
    configureSetup: (project) => configureSetup(context, project),
    rerunSetup: (project, tree) => rerunSetup(context, project, tree),
    mountMenu: (host, project, tree) => mountMenu(context, host, project, tree)
  }
}

function mountMenu(ctx, host, project, tree) {
  if (!host) return
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'btn-icon ws-worktree-menu'
  button.textContent = '⋯'
  button.title = tree ? '工作樹選單' : '初始化腳本設定'
  button.setAttribute('aria-label', button.title)
  const open = (event) => {
    event.preventDefault()
    event.stopPropagation()
    const source = typeof project === 'function' ? project() : project
    if (!source) return
    const rect = button.getBoundingClientRect()
    showMenu({ x: rect.left, y: rect.bottom }, tree ? [
      { label: '重新執行初始化腳本', onSelect: () => void rerunSetup(ctx, source, tree) }
    ] : [
      { label: '設定初始化腳本', onSelect: () => configureSetup(ctx, source) }
    ])
  }
  button.addEventListener('click', open)
  if (tree) host.addEventListener('contextmenu', open)
  host.appendChild(button)
}

async function addWorktree(ctx) {
  const source = ctx.currentProject()
  if (!source) return
  try {
    const data = unwrap(await ctx.api.worktreeList(source.id))
    const presets = await ctx.getPresets()
    if (ctx.currentProject()?.id !== source.id) return
    const branch = data.trees.find((tree) => tree.current)?.branch || 'HEAD'
    openInlineForm((form) => ctx.formHost().prepend(form), {
      label: '新增工作樹',
      fields: worktreeFields({ branch, presets, setupScript: source.setupScript }),
      confirmText: '建立',
      onSubmit: (selection) => createWorktree(ctx, source, selection)
    })
  } catch {
    ctx.notify('讀取 worktree 設定失敗', 'error')
  }
}

/** @returns {Promise<boolean>} 沒建成就留著表單，改個名字再試 */
async function createWorktree(ctx, source, selection) {
  let made
  try {
    made = unwrap(await ctx.api.worktreeAdd(source.id, selection.name, selection.base))
  } catch (error) {
    ctx.notify(error?.message || '建立 worktree 失敗', 'error')
    return false
  }
  await finishWorktree(ctx, source, made, selection)
  return true
}

async function finishWorktree(ctx, source, made, selection) {
  let stage = 'worktree 已建立，但重新載入專案清單失敗；工作樹已保留'
  try {
    await ctx.reloadList()
    if (!made.projectId) throw new Error('NO_PROJECT')
    stage = 'worktree 已建立，但專案已切換；工作樹已保留'
    if (ctx.currentProject()?.id !== source.id) throw new Error('PROJECT_CHANGED')
    stage = 'worktree 已建立，但切換到新專案失敗；工作樹已保留'
    if (!await ctx.selectProject(made.projectId)) throw new Error('SWITCH_FAILED')
    if (selection.setup) {
      stage = 'worktree 已建立，但啟動初始化腳本失敗；工作樹已保留'
      if (!await ctx.runSetup(source.setupScript, { setupProjectId: made.projectId })) throw new Error('SETUP_FAILED')
    }
    if (selection.preset) {
      stage = 'worktree 已建立，但開啟 agent 終端機失敗；工作樹已保留'
      if (ctx.currentProject()?.id !== made.projectId || !await ctx.newAgent(selection.preset)) throw new Error('AGENT_FAILED')
    }
    ctx.notify(selection.setup ? 'worktree 已建立，初始化腳本已送到新終端機' : '已建立 worktree')
  } catch {
    ctx.notify(!made.projectId ? 'worktree 已建立，但加入專案清單失敗；工作樹已保留' : stage, 'error')
  }
}

/** 跟 main 的 worktree.js 收的副檔名一致 */
const SETUP_SCRIPT = {
  win32: { example: 'scripts/setup.ps1', kinds: '.ps1、.cmd、.bat' },
  darwin: { example: 'scripts/setup.sh', kinds: '.sh、.zsh、.command' },
  linux: { example: 'scripts/setup.sh', kinds: '.sh、.desktop' }
}[window.electronAPI.platform]

function configureSetup(ctx, project) {
  openInlineForm((form) => ctx.formHost().prepend(form), {
    label: '初始化腳本',
    fields: [{
      key: 'rel', label: '初始化腳本', value: project.setupScript || '', placeholder: SETUP_SCRIPT.example, showLabel: true,
      hint: `填專案裡的路徑，只收 ${SETUP_SCRIPT.kinds}；清空就是不執行`
    }],
    confirmText: '儲存',
    onSubmit: async ({ rel }) => {
      try {
        unwrap(await ctx.api.setSetupScript(project.id, rel))
        await ctx.reloadList()
        ctx.notify('已儲存初始化腳本設定')
        return true
      } catch (error) {
        ctx.notify(error?.message || '儲存初始化腳本失敗', 'error')
        return false
      }
    }
  })
}

async function rerunSetup(ctx, source, tree) {
  let stage = '加入 worktree 專案清單失敗；工作樹已保留'
  try {
    const target = tree.projectId ? tree : unwrap(await ctx.api.worktreeAdopt(source.id, tree.path))
    await ctx.reloadList()
    if (ctx.currentProject()?.id !== source.id) throw new Error('PROJECT_CHANGED')
    stage = '切換到 worktree 專案失敗；工作樹已保留'
    if (!await ctx.selectProject(target.projectId)) throw new Error('SWITCH_FAILED')
    stage = '啟動初始化腳本失敗；工作樹已保留'
    const script = ctx.currentProject()?.setupScript || source.setupScript
    if (!await ctx.runSetup(script, { setupProjectId: target.projectId })) throw new Error('SETUP_FAILED')
    ctx.notify('初始化腳本已送到 worktree 的新終端機')
  } catch {
    ctx.notify(stage, 'error')
  }
}
