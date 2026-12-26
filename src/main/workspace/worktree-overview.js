'use strict'

/**
 * 工作樹總覽（Main Process）：每棵樹改了幾個檔案、落後多少、跟哪一棵改到同一個檔案。
 *
 * 多個 AI 各自在一棵工作樹裡改東西時，git 要等到合併那一刻才會說「撞到了」；
 * 這裡把每棵樹動過的檔案（**含還沒提交的**）兩兩對照，先講出來。
 *
 * **只讀不寫**。基準一律是兩棵樹的合併基準點，不是哪一條分支的頂端：
 * 從功能分支開出來的兩棵樹，那條分支原本的改動不能算成「兩邊都改了」。
 */

const worktree = require('./worktree')
const git = require('./git')
const { fail } = require('../user-error')

/** 同時問幾棵樹（一棵一趟 `git status`，全部一起跑硬碟會很忙） */
const BATCH = 4
/** 一棵樹最多回幾筆撞到的檔案（數字照實算，只有清單會截） */
const MAX_OVERLAPS = 100
const CACHE_MAX = 1000

/** 兩個提交之間的答案永遠不變，定時重問時直接拿。 @type {Map<string, any>} */
const cache = new Map()

async function cached(key, load) {
  if (cache.has(key)) return cache.get(key)
  const value = await load()
  if (cache.size >= CACHE_MAX) cache.clear()
  cache.set(key, value)
  return value
}

/** @returns {Promise<string>} 沒有共同起點回空字串 */
function mergeBase(cwd, a, b) {
  if (a === b) return Promise.resolve(a)
  return cached(`base ${[a, b].sort().join(' ')}`, async () => {
    const res = await worktree.run(cwd, ['merge-base', a, b])
    return res.code === 0 ? res.stdout.trim() : ''
  })
}

/** @returns {Promise<string[]>} */
function committedFiles(cwd, from, to) {
  if (!from || from === to) return Promise.resolve([])
  return cached(`diff ${from} ${to}`, async () => {
    const res = await worktree.run(cwd, ['diff', '--name-only', '-z', '--no-renames', from, to, '--'])
    if (res.code !== 0) throw fail('DIFF_FAILED', '比較失敗')
    return res.stdout.split('\0').filter(Boolean)
  })
}

function behindCount(cwd, head, target) {
  if (head === target) return Promise.resolve(0)
  return cached(`behind ${head} ${target}`, async () => {
    const res = await worktree.run(cwd, ['rev-list', '--count', `${head}..${target}`, '--'])
    return res.code === 0 ? Number(res.stdout.trim()) || 0 : 0
  })
}

/**
 * 一棵樹現在的樣子。讀不到（資料夾被刪了、磁碟沒接上）回 null，不讓其他棵跟著看不到。
 * @param {{ path: string, bare: boolean }} tree
 */
async function readTree(tree) {
  if (tree.bare) return null
  try {
    const res = await worktree.run(tree.path, ['status', '--porcelain=v2', '-b', '-z', '-uall', '--no-renames'])
    const head = /(?:^|\0)# branch\.oid ([0-9a-f]{40,64})(?:\0|$)/.exec(res.stdout)?.[1]
    if (res.code !== 0 || !head) return null
    const parsed = git.parseStatus(res.stdout)
    return {
      head,
      dirty: parsed.files.map((file) => file.path),
      truncated: parsed.truncated,
      unpushed: await git.unpushedCount(tree.path, parsed)
    }
  } catch {
    return null
  }
}

async function readAll(trees) {
  const out = []
  for (let i = 0; i < trees.length; i += BATCH) {
    out.push(...await Promise.all(trees.slice(i, i + BATCH).map(readTree)))
  }
  return out
}

/** 從 `base` 分開之後，這棵樹動過的所有檔案（提交過的＋還沒提交的） */
async function touchedSince(cwd, state, base) {
  return new Set([...await committedFiles(cwd, base, state.head), ...state.dirty])
}

/** @returns {Promise<string[]>} 兩棵樹都動過的檔案 */
async function sharedFiles(cwd, a, b) {
  const base = await mergeBase(cwd, a.head, b.head)
  const [left, right] = await Promise.all([touchedSince(cwd, a, base), touchedSince(cwd, b, base)])
  return [...left].filter((file) => right.has(file)).sort()
}

/** @returns {Promise<Array<Array<{ path: string, tree: number }>>>} 每棵樹各自撞到的檔案 */
async function findOverlaps(cwd, states) {
  const out = states.map(() => [])
  for (let i = 0; i < states.length; i += 1) {
    for (let j = i + 1; j < states.length; j += 1) {
      if (!states[i] || !states[j]) continue
      for (const file of await sharedFiles(cwd, states[i], states[j])) {
        out[i].push({ path: file, tree: j })
        out[j].push({ path: file, tree: i })
      }
    }
  }
  return out
}

async function statOf(cwd, state, main) {
  if (!state) return null
  const base = main ? await mergeBase(cwd, main.head, state.head) : ''
  return {
    changed: (await touchedSince(cwd, state, base)).size,
    dirty: state.dirty.length,
    truncated: state.truncated,
    behind: main ? await behindCount(cwd, state.head, main.head) : 0,
    unpushed: state.unpushed
  }
}

/**
 * `list()` 的每一棵再加上 `stat` 與 `overlaps`。只有一棵樹時不用算，原樣回去。
 *
 * @param {string} projectId
 * @returns {Promise<{ supported: boolean, trees: Array<any> }>}
 */
async function overview(projectId) {
  const { supported, trees } = await worktree.list(projectId)
  if (trees.length < 2) return { supported, trees }
  const cwd = trees.find((tree) => tree.current)?.path || trees[0].path
  const states = await readAll(trees)
  const overlaps = await findOverlaps(cwd, states)
  const stats = await Promise.all(states.map((state) => statOf(cwd, state, states[0])))
  return {
    supported,
    trees: trees.map((tree, index) => ({
      ...tree,
      stat: stats[index],
      overlapFiles: new Set(overlaps[index].map((item) => item.path)).size,
      overlapTrees: new Set(overlaps[index].map((item) => item.tree)).size,
      overlaps: overlaps[index].slice(0, MAX_OVERLAPS).map((item) => ({
        path: item.path,
        treePath: trees[item.tree].path
      }))
    }))
  }
}

/**
 * 同一個檔案在兩棵樹裡現在的樣子（都讀磁碟，含還沒提交的）。
 * 兩個路徑都要對得回 `git worktree list` 列出來的樹。
 *
 * @param {string} projectId
 * @param {string} relPath
 * @param {string} leftTree
 * @param {string} rightTree
 * @returns {Promise<{ original: string, modified: string, binary: boolean, truncated: boolean }>}
 */
async function fileVersions(projectId, relPath, leftTree, rightTree) {
  const rel = git.relPathOf(relPath)
  const left = await worktree.locate(projectId, leftTree)
  const right = await worktree.locate(projectId, rightTree)
  const [a, b] = await Promise.all([
    git.readWorking(left.tree.path, rel),
    git.readWorking(right.tree.path, rel)
  ])
  const truncated = a.truncated || b.truncated
  const binary = a.text.includes('\0') || b.text.includes('\0')
  return (binary || truncated)
    ? { original: '', modified: '', binary, truncated }
    : { original: a.text, modified: b.text, binary: false, truncated: false }
}

module.exports = { overview, fileVersions }
