'use strict'

/**
 * 性質測試的共用外殼（fast-check）：每一條講的是「不管輸入長怎樣都要成立的規則」。
 * 失敗時會印出縮到最小的反例與種子；要重跑同一組：`SEED=<種子> node scripts/test-x.js`。
 */

const fc = require('fast-check')

if (process.env.SEED) fc.configureGlobal({ seed: Number(process.env.SEED) })

const queue = []

/**
 * @param {string} name 規則，用白話寫
 * @param {import('fast-check').Arbitrary<any> | import('fast-check').Arbitrary<any>[]} arbs
 * @param {(...values: any[]) => unknown} check 回 false 或丟錯＝不成立；可以是 async
 * @param {{ runs?: number, skip?: string }} [opts] `skip` 有字就跳過並印出原因（例如這台沒有那個工具）
 */
function property(name, arbs, check, opts = {}) {
  queue.push({ name, arbs: [arbs].flat(), check, opts })
}

async function run() {
  let failed = 0
  let skipped = 0
  for (const { name, arbs, check, opts } of queue) {
    if (opts.skip) {
      skipped += 1
      console.log(`SKIP  ${name}（${opts.skip}）`)
      continue
    }
    try {
      await fc.assert(fc.asyncProperty(...arbs, async (...values) => check(...values)), {
        numRuns: opts.runs || 200,
        // 找到反例後縮小也要時間：到點就拿目前最小的那個來報
        interruptAfterTimeLimit: 40_000
      })
      console.log(`PASS  ${name}`)
    } catch (error) {
      failed += 1
      // 先講哪裡不對，再講是什麼輸入弄壞的
      const why = String(error?.cause?.stack || '').split('\n').filter((line) => !line.includes('node_modules')).slice(0, 24)
      console.log(`FAIL  ${name}\n${[...why, ...String(error?.message || error).split('\n').slice(0, 8)].join('\n')}`)
    }
  }
  console.log(`\n${queue.length - failed - skipped} 條成立、${failed} 條失敗、${skipped} 條跳過`)
  process.exit(failed ? 1 : 0)
}

module.exports = { fc, property, run }
