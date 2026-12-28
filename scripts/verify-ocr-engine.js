#!/usr/bin/env node
'use strict'
/**
 * 用真模型驗 OCR 引擎（build-ocr-engine.yml 用）：照 App 的參數起 llama-server、辨識一張圖；
 * 有給 --pdf 就再照 App 的流程裝 PDF 執行環境，翻一頁掃描 PDF。
 *
 *   node scripts/verify-ocr-engine.js --engine <官方包＋疊加包> --models <模型資料夾> --sample <png/pdf 資料夾> \
 *     [--device none|MTL0] [--pdf <安裝資料夾> --layout <PP-DocLayoutV3 資料夾>]
 */
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { parseArgs } = require('node:util')

const { values: args } = parseArgs({ options: { engine: { type: 'string' }, models: { type: 'string' }, sample: { type: 'string' },
  device: { type: 'string', default: 'none' }, pdf: { type: 'string' }, layout: { type: 'string' } } })
const PORT = 18090
const base = `http://127.0.0.1:${PORT}`
const EXPECT = ['AxonDeck', 'quarterly revenue', '螢幕翻譯']

async function startServer() {
  const child = spawn(path.resolve(args.engine, 'llama-server'), [
    '-m', path.join(args.models, 'Unlimited-OCR-2-Q8_0.gguf'), '--mmproj', path.join(args.models, 'mmproj-Unlimited-OCR-2-F16.gguf'),
    '--host', '127.0.0.1', '--port', String(PORT), '--ctx-size', '16384', '--parallel', '1', '--special', '--reasoning', 'off',
    '--device', args.device, ...(args.device === 'none' ? ['--gpu-layers', '0', '--no-mmproj-offload'] : ['--mmproj-device', args.device])
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log = (log + data).slice(-6000) })
  const end = Date.now() + 300_000
  while (Date.now() < end) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`llama-server 結束（${child.exitCode ?? child.signalCode}）\n${log}`)
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return { child, log: () => log }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  child.kill('SIGKILL')
  throw new Error(`llama-server 沒起來\n${log}`)
}

async function recognize() {
  const image = `data:image/png;base64,${fs.readFileSync(path.join(args.sample, 'sample.png')).toString('base64')}`
  const response = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(900_000),
    body: JSON.stringify({ temperature: 0, max_tokens: 1024, messages: [{ role: 'user', content: [
      { type: 'text', text: '<PAGE>' }, { type: 'image_url', image_url: { url: image } }, { type: 'text', text: 'Multi page parsing.' }] }] }) })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${await response.text()}`)
  const text = (await response.json()).choices[0].message.content
  console.log(text)
  const missing = EXPECT.filter((word) => !text.includes(word))
  if (missing.length) throw new Error(`辨識結果少了：${missing.join('、')}`)
}

function translatePdf(python, dir, env) {
  const output = path.join(dir, 'result.pdf')
  fs.rmSync(output, { force: true })
  const child = spawn(python, ['-I', '-B', '-u', path.resolve(__dirname, '../src/main/pdf-translate/worker.py')],
    { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PYTHONUTF8: '1', AXONDECK_PDF_WORKER: '1', ...env } })
  child.stdin.write(JSON.stringify({ inputPath: path.resolve(args.sample, 'sample.pdf'), outputPath: output,
    layoutDir: path.resolve(args.layout), targetLang: '繁體中文', ocrModel: 'unlimitedocr2q8', layoutDevice: 'cpu',
    endpoint: { baseUrl: `${base}/v1`, apiKey: '' } }) + '\n')
  return new Promise((resolve, reject) => {
    let done = null
    const seen = []
    require('node:readline').createInterface({ input: child.stdout }).on('line', (line) => {
      const message = JSON.parse(line)
      if (message.type === 'translate') {
        seen.push(message.text)
        child.stdin.write(JSON.stringify({ id: message.id, text: `譯文 ${seen.length}` }) + '\n')
      } else if (message.type === 'done') done = message
      else if (message.type === 'error') reject(new Error(`worker：${line}`))
    })
    child.once('error', reject)
    child.once('close', (code) => {
      console.log('PDF 段落：', seen)
      if (code || !done?.translatedBlocks || !fs.statSync(output).size) reject(new Error(`PDF 沒翻成（結束碼 ${code}）${JSON.stringify(done)}`))
      else resolve(done)
    })
  })
}

async function main() {
  const server = await startServer()
  try {
    let started = Date.now()
    await recognize()
    console.log(`OCR 通過（${args.device}，${Math.round((Date.now() - started) / 1000)} 秒）`)
    if (!args.pdf) return
    const runtime = require('../src/main/pdf-translate/runtime')
    const dir = path.resolve(args.pdf)
    started = Date.now()
    let stage = ''
    await runtime.install({ dir, onProgress: (p) => { if (p.stage !== stage) console.log(stage = p.stage) } })
    if (!runtime.isReady(dir)) throw new Error('裝完卻判定沒裝好')
    console.log(`PDF 執行環境裝好（${Math.round((Date.now() - started) / 1000)} 秒）`)
    console.log('PDF 通過', await translatePdf(runtime.pythonExe(dir), dir, runtime.isolatedEnv(dir)))
  } catch (error) {
    console.error(server.log())
    throw error
  } finally { server.child.kill('SIGKILL') }
}

main().catch((error) => { console.error(error); process.exit(1) })
