'use strict'

/**
 * 終端機畫面在手機上看時的兩件事：
 * - 只把正在看的那一格送給手機；手機收不過來就先停，等它追上再整份重抓。
 * - 一顆終端機只有一種寬度：手機要用就調成手機的寬度，電腦那格先跟著縮，電腦點一下就拿回去。
 */

/** @param {{ terminal: () => any, tellPages: (channel: string, payload: any) => void }} deps */
function createScreens({ terminal, tellPages }) {
  /** @type {Map<any, { id: string, stale: boolean }>} */
  const watching = new Map()
  /** 終端機 id → 哪支手機正在用它的寬度 @type {Map<string, { link: any, cols: number, rows: number }>} */
  const held = new Map()
  /** 目前的寬高：手機只看不調時，要照這個畫 @type {Map<string, { cols: number, rows: number }>} */
  const sizes = new Map()

  const size = (value, min, max) => (Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : 0)
  const announce = (id) => {
    const row = held.get(id)
    tellPages('remote:termSize', { id, cols: row?.cols || 0, rows: row?.rows || 0 })
  }

  function free(link, id) {
    if (!id || held.get(id)?.link !== link) return
    held.delete(id)
    announce(id)
  }

  async function watch(link, id, wantedCols, wantedRows) {
    const key = String(id)
    const before = watching.get(link)?.id
    if (before && before !== key) free(link, before)
    watching.set(link, { id: key, stale: false })
    const cols = size(wantedCols, 20, 300)
    const rows = size(wantedRows, 8, 200)
    if (cols && rows) {
      held.set(key, { link, cols, rows })
      announce(key)
    } else free(link, key)
    const known = cols && rows ? { cols, rows } : sizes.get(key)
    let snapshot
    try { snapshot = await terminal().openSession(key, known?.cols, known?.rows) } catch (error) {
      free(link, key)
      throw error
    }
    return { ...snapshot, ...(known || { cols: 120, rows: 32 }), held: Boolean(cols && rows) }
  }

  return {
    watch,
    unwatch(link) {
      free(link, watching.get(link)?.id)
      watching.delete(link)
    },
    resize(link, cols, rows) {
      const id = watching.get(link)?.id
      const row = id && held.get(id)
      if (!row || row.link !== link) return false
      const next = { link, cols: size(cols, 20, 300), rows: size(rows, 8, 200) }
      held.set(id, next)
      announce(id)
      return terminal().resizeSession(id, next.cols, next.rows)
    },
    /** 電腦上的人點了那一格：寬度還給電腦 */
    takeBack(id) {
      const row = held.get(id)
      if (!row) return false
      held.delete(id)
      row.link.event('terminal:taken', { id })
      announce(id)
      return true
    },
    noteSize(id, cols, rows) {
      if (!cols || !rows) return
      sizes.set(id, { cols, rows })
      for (const [link, row] of watching) if (row.id === id) link.event('terminal:size', { id, cols, rows })
    },
    data(payload) {
      for (const [link, row] of watching) {
        if (row.id !== payload.id || row.stale) continue
        if (!link.crowded()) { link.event('terminal:data', payload); continue }
        row.stale = true
        link.whenDrained(() => { row.stale = false; link.event('terminal:stale', { id: row.id }) })
      }
    },
    heldSizes: () => [...held].map(([id, { cols, rows }]) => ({ id, cols, rows }))
  }
}

module.exports = { createScreens }
