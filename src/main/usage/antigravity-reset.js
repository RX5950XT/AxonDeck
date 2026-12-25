'use strict'

/**
 * 用掉一次 Antigravity 的額度重置（agy 叫 banked reset）。
 *
 * Google 沒有公開文件；協定是 agy 1.6.4 內嵌的 protobuf 描述檔寫的（2026-12-25）：
 *   POST v1internal:claimBankedQuotaReset { project, resetId, requestId } → { quotaSummary }
 * 開發當時帳號沒有收到過重置，**真的兌換沒有實測過**，只驗過查詢那一段與假上游。
 */

const { randomUUID } = require('crypto')
const credential = require('../agy/credential')
const { antigravityHeaders, parseBankedResets } = require('./antigravity')
const { ENDPOINTS } = require('./constants')
const { fetchJson, UsageError } = require('./shared')

async function acquireAuth(acquire) {
  try {
    return await acquire()
  } catch (error) {
    throw new UsageError(error.code || 'CREDENTIAL_ERROR', error.userMessage || 'Antigravity 憑證暫時無法使用')
  }
}

function post(base, method, auth, body, options) {
  return fetchJson(`${base}/v1internal:${method}`, {
    ...options,
    method: 'POST',
    headers: antigravityHeaders(auth.token),
    body: JSON.stringify({ ...(auth.project ? { project: auth.project } : {}), ...body })
  })
}

/**
 * 現在去問一次這張還在不在、能不能用，順便記住是哪個端點給的（兌換要送回同一個）。
 * 面板上的是快取：額度可能剛用完（變成能用），也可能剛在 agy 裡用掉。
 */
async function findReset(auth, resetId, fetchImpl) {
  let answered = false
  let lastError = null
  for (const base of ENDPOINTS.antigravityBases) {
    try {
      const summary = await post(base, 'retrieveUserQuotaSummary', auth, {}, { fetchImpl })
      answered = true
      const credit = parseBankedResets(summary)?.credits.find((item) => item.id === resetId)
      if (credit) return { base, credit }
    } catch (error) {
      if (error.status === 401) throw error
      lastError = error
    }
  }
  if (!answered) throw lastError
  return null
}

/**
 * @param {string} resetId
 * @param {{ fetchImpl?: Function, acquire?: Function, invalidateToken?: Function }} [deps]
 * @returns {Promise<'reset' | 'noCredit' | 'belowThreshold' | 'planManagerOnly' | 'notClaimable' | 'unconfirmed'>}
 */
async function claimAntigravityReset(resetId, deps = {}) {
  const { fetchImpl, acquire = credential.acquire, invalidateToken = credential.invalidateToken } = deps
  let auth = await acquireAuth(acquire)
  let found
  try {
    found = await findReset(auth, resetId, fetchImpl)
  } catch (error) {
    if (error.status !== 401) throw error
    invalidateToken()
    auth = await acquireAuth(acquire)
    found = await findReset(auth, resetId, fetchImpl)
  }
  if (!found) return 'noCredit'
  if (found.credit.blocked) return found.credit.blocked

  try {
    // 只送一次：這支會扣次數，逾時不代表沒扣
    await post(found.base, 'claimBankedQuotaReset', auth, { resetId, requestId: randomUUID() }, { fetchImpl, retries: 1 })
    return 'reset'
  } catch (error) {
    if (error.status >= 400 && error.status < 500) {
      throw new UsageError('AGY_RESET_FAILED', `Google 拒絕了這次重置（HTTP ${error.status}），次數沒有扣`, error.status)
    }
    return 'unconfirmed'
  }
}

module.exports = { claimAntigravityReset }
