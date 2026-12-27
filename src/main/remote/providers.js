'use strict'

/** 手機看得到、改得了的雲端供應商。金鑰只進不出：手機只知道有沒有填。 */

const { fail } = require('../user-error')
const cloud = require('../cloud-providers')

const publicRow = ({ apiKey, ...row }) => ({ ...row, hasKey: Boolean(apiKey), locked: row.id === cloud.AGY_ID })

/** @param {any} store @param {(list: any[]) => void} save */
function createProviders(store, save) {
  const list = () => cloud.read(store).map(publicRow)
  return {
    list,
    /** 沒帶 `apiKey`＝不動；換了網址就一定要重填，免得舊金鑰被送到新網址 */
    save(raw) {
      const rows = cloud.read(store)
      const old = rows.find((row) => row.id === raw?.id)
      if (raw?.id === cloud.AGY_ID) throw fail('LOCKED', '反向代理由電腦自己管理')
      const typed = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : ''
      const moved = old && String(raw.apiUrl ?? old.apiUrl).trim() !== old.apiUrl
      if (moved && old.apiKey && !typed) throw fail('KEY_NEEDED', '換了網址，請重新填一次金鑰')
      const next = {
        ...(old || { id: `p${Date.now().toString(36)}`, models: [] }),
        ...(typeof raw?.name === 'string' ? { name: raw.name } : {}),
        ...(typeof raw?.apiUrl === 'string' ? { apiUrl: raw.apiUrl } : {}),
        ...(Array.isArray(raw?.models) ? { models: raw.models } : {}),
        apiKey: typed || old?.apiKey || ''
      }
      let clean
      try { clean = cloud.sanitize(old ? rows.map((row) => (row.id === old.id ? next : row)) : [...rows, next]) } catch (error) { throw fail('BAD_PROVIDER', error.message) }
      save(clean)
      return list()
    },
    remove(id) {
      if (id === cloud.AGY_ID) throw fail('LOCKED', '反向代理由電腦自己管理')
      save(cloud.read(store).filter((row) => row.id !== id))
      return list()
    }
  }
}

module.exports = { createProviders }
