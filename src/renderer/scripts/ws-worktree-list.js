import { toolIcon } from './ws-tool-icons.js'

/**
 * Git 面板的「工作樹」清單：一棵一張小卡。
 * 第一行是分支與裡面那個 AI 的狀態，第二行是改了多少、落後多少、跟誰撞到同一個檔案。
 *
 * 只負責畫；切換、加入、移除、開 diff 都由呼叫端給。
 */

/** 一棵樹裡開好幾個 AI 時先講哪一個：等人的最急 */
const STATE_ORDER = ['waiting', 'running', 'idle']

export function treeLabel(tree) {
  return tree.branch || `(${tree.head})`
}

function pathKey(value) {
  const text = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-z]:/i.test(text) ? text.toLowerCase() : text
}

/** 終端機現在待在哪棵樹：看它的資料夾（cd 過去也算），看不出來才看它屬於哪個專案。 */
function treeOf(trees, session) {
  const cwd = pathKey(session.liveCwd || session.cwd)
  const inside = trees
    .filter((tree) => cwd === pathKey(tree.path) || cwd.startsWith(`${pathKey(tree.path)}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]
  return inside || trees.find((tree) => tree.projectId && tree.projectId === session.projectId)
}

function agentsIn(trees, tree, sessions) {
  return sessions
    .filter((item) => item.isAi && STATE_ORDER.includes(item.state) && treeOf(trees, item) === tree)
    .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state))
}

function textEl(tag, className, text) {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

function iconButton(className, text, title, label, onClick) {
  const button = textEl('button', className, text)
  button.type = 'button'
  button.title = title
  button.setAttribute('aria-label', label)
  button.addEventListener('click', onClick)
  return button
}

function statText({ stat, prunable }) {
  if (!stat) return prunable ? '資料夾不見了' : '讀不到狀態'
  const changed = stat.changed ? `改 ${stat.changed}${stat.truncated ? '+' : ''} 檔` : '沒有變更'
  return stat.behind ? `${changed}・落後 ${stat.behind}` : changed
}

function statTitle(tree, main) {
  const { stat } = tree
  if (!stat) return tree.prunable ? '資料夾被刪掉了，按 × 可以從清單清掉' : '資料夾可能不在了，或磁碟沒接上'
  const base = treeLabel(main)
  return [
    tree.main ? `${stat.dirty} 個檔案還沒提交` : `跟 ${base} 分開後改了 ${stat.changed} 個檔案，其中 ${stat.dirty} 個還沒提交`,
    stat.behind ? `比 ${base} 少 ${stat.behind} 個提交` : '',
    stat.unpushed ? `${stat.unpushed} 個提交還沒推上遠端` : ''
  ].filter(Boolean).join('\n')
}

/**
 * @param {{
 *   host: HTMLElement,
 *   sessions: () => Array<any>,
 *   onOpen: (tree: any) => void,
 *   onAdopt: (tree: any) => void,
 *   onRemove: (tree: any) => void,
 *   onSession: (session: any) => void,
 *   onDiff: (relPath: string, other: any, tree: any) => void,
 *   mountMenu: (row: HTMLElement, tree: any) => void
 * }} options
 */
export function createWorktreeList(options) {
  const { host } = options
  let trees = []
  let painted = ''
  /** 攤開撞檔清單的那幾棵（重畫之後要留著） */
  const expanded = new Set()

  function paint(next) {
    const key = JSON.stringify(next)
    if (key === painted) return
    painted = key
    trees = next
    host.replaceChildren(...(trees.length > 1
      ? trees.map(buildItem)
      : [textEl('p', 'ws-worktree-empty', '只有主工作樹。按＋開一個新分支的工作樹。')]))
    paintAgents()
  }

  function clear() {
    trees = []
    painted = ''
    expanded.clear()
    host.replaceChildren()
  }

  /** 終端機狀態一直在變，只換那一格，不重畫整張清單 */
  function paintAgents() {
    const sessions = options.sessions()
    for (const [index, slot] of host.querySelectorAll('.ws-worktree-agents').entries()) {
      const agents = agentsIn(trees, trees[index], sessions)
      const key = JSON.stringify(agents.map((item) => [item.id, item.preset, item.title, item.stateLabel]))
      if (slot.dataset.key === key) continue
      slot.dataset.key = key
      slot.replaceChildren(...(agents.length ? [buildAgent(agents)] : []))
    }
  }

  function buildAgent(agents) {
    const [first] = agents
    const title = agents.map((item) => `${item.title} · ${item.stateLabel}`).join('\n')
    const button = iconButton('ws-worktree-agent', '', `${title}\n點一下打開`, `${title}，打開這個終端機`,
      () => options.onSession(first))
    button.dataset.state = first.failed ? 'failed' : first.state
    const logo = toolIcon(first.preset || 'shell')
    if (logo) button.appendChild(logo)
    button.append(first.stateLabel + (agents.length > 1 ? ` +${agents.length - 1}` : ''))
    return button
  }

  function buildItem(tree) {
    const item = document.createElement('div')
    item.className = tree.current ? 'ws-worktree-item is-current' : 'ws-worktree-item'
    item.append(buildRow(tree), ...buildMeta(tree))
    return item
  }

  function buildRow(tree) {
    const row = document.createElement('div')
    row.className = 'ws-worktree-row'
    row.title = tree.path
    row.append(textEl('span', 'ws-worktree-branch', treeLabel(tree)))
    if (tree.main || tree.locked) row.append(textEl('span', 'ws-worktree-tag', tree.main ? '主' : '鎖定'))
    row.append(textEl('span', 'ws-worktree-agents', ''))
    const label = treeLabel(tree)
    if (!tree.current && tree.projectId) {
      row.append(iconButton('ws-worktree-open', '⇗', '切到這個工作樹', `切到 ${label}`, () => options.onOpen(tree)))
    }
    if (!tree.current && !tree.projectId) {
      // 已經存在但側欄沒有它（別的地方建的、或上次移除專案時拿掉了）：
      // 只看得到卻切不過去很奇怪，給一顆「加入」
      row.append(iconButton('ws-worktree-open', '＋', '加進側欄的專案清單', `加入 ${label}`, () => options.onAdopt(tree)))
    }
    if (!tree.main) {
      row.append(iconButton('ws-worktree-del', '×', '移除這個工作樹', `移除 ${label}`, () => options.onRemove(tree)))
    }
    options.mountMenu(row, tree)
    return row
  }

  function buildMeta(tree) {
    const meta = document.createElement('div')
    meta.className = 'ws-worktree-meta'
    const stat = textEl('span', 'ws-worktree-stat', statText(tree))
    stat.title = statTitle(tree, trees[0])
    meta.append(stat)
    if (!tree.overlapFiles) return [meta]

    const list = buildOverlaps(tree)
    const other = trees.find((one) => one.path === tree.overlaps[0].treePath)
    const who = tree.overlapTrees > 1 ? `${tree.overlapTrees} 棵` : `${treeLabel(other)} `
    const toggle = textEl('button', 'ws-worktree-clash', `跟 ${who}撞 ${tree.overlapFiles} 檔`)
    toggle.type = 'button'
    toggle.title = '兩邊都改過同一個檔案，合併時可能要處理。點一下看是哪些'
    const sync = () => {
      list.hidden = !expanded.has(tree.path)
      toggle.setAttribute('aria-expanded', String(!list.hidden))
    }
    toggle.addEventListener('click', () => {
      if (!expanded.delete(tree.path)) expanded.add(tree.path)
      sync()
    })
    sync()
    meta.append(toggle)
    return [meta, list]
  }

  function buildOverlaps(tree) {
    const list = document.createElement('div')
    list.className = 'ws-worktree-overlaps'
    for (const overlap of tree.overlaps) {
      const other = trees.find((one) => one.path === overlap.treePath)
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'ws-worktree-overlap'
      button.title = `${overlap.path}\n看 ${treeLabel(other)} 跟 ${treeLabel(tree)} 的差異`
      button.append(textEl('span', 'ws-worktree-overlap-path', overlap.path))
      if (tree.overlapTrees > 1) button.append(textEl('span', 'ws-worktree-tag', treeLabel(other)))
      button.addEventListener('click', () => options.onDiff(overlap.path, other, tree))
      list.append(button)
    }
    if (tree.overlaps.length >= 100) list.append(textEl('p', 'ws-tree-note', '只列出前面一部分'))
    return list
  }

  return { paint, paintAgents, clear }
}
