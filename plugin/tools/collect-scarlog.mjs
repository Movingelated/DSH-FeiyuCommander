#!/usr/bin/env node
// collect-scarlog.mjs -- 把一局的 scarlog + state.txt 收成一份可 diff 的摘要。
//
// 为什么需要它：多人局的验收全靠「两台机器的同一件事对不对得上」——
// 同一个 TGT 是不是相同坐标、对端的 netApplied 是不是真的涨了、modver 是不是一致。
// 整个 scarlog 有几十万行，人肉对不出来，diff 也会被时间戳淹没。
//
// 所以这里只抽【决定性的那几类行】，按行首归一化（去掉时间戳前缀），
// 让两台机器的输出可以直接 diff。
//
// 用法：
//   node plugin/tools/collect-scarlog.mjs --label t1
//   node plugin/tools/collect-scarlog.mjs --label t2 --out H:\somewhere
//
// 产出 <out>/<label>/：
//   summary.txt   所有关键行的归一化摘要
//   tgt.txt       只含 TGT 行（多人验收最关键的那一类）
//   net.txt       只含 NET 行（广播收发）
//   state-key.txt state.txt 里的关键字段（modver / sync / netApplied / situations）
//   meta.json     采集时的机器名、时间、文件路径、行数
//
// 退出码：0 成功；1 找不到 scarlog；2 参数错。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CRLF = '\r\n'

function L(...lines) {
  return lines.join(CRLF)
}

// ---------------------------------------------------------------------------
// 项目根与游戏目录
// ---------------------------------------------------------------------------
function findRepoRoot(start) {
  let dir = start
  for (let i = 0; i < 8; i++) {
    try {
      if (fs.existsSync(path.join(dir, 'plugin', 'index.js'))) return dir
    } catch {}
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

const REPO = findRepoRoot(HERE)
if (REPO === null) {
  console.error('找不到项目根（往上 8 层都没有 plugin/index.js）')
  process.exit(2)
}

// 游戏目录：和插件同一套候选逻辑，但这里只做最简版 ——
// 真正的探测在 plugin/index.js 里，这里不重复实现整个链条。
function findGameDir() {
  const cands = [
    path.join(os.homedir(), 'Documents', 'My Games', 'Age of Empires IV'),
    path.join(os.homedir(), 'OneDrive', 'Documents', 'My Games', 'Age of Empires IV'),
  ]
  for (const c of cands) {
    try {
      if (fs.existsSync(path.join(c, 'state.txt'))) return c
    } catch {}
  }
  // 再来一轮：~/OneDrive* 下的任意 Documents
  try {
    for (const d of fs.readdirSync(os.homedir())) {
      if (!/^OneDrive/i.test(d)) continue
      const c = path.join(os.homedir(), d, 'Documents', 'My Games', 'Age of Empires IV')
      if (fs.existsSync(path.join(c, 'state.txt'))) return c
    }
  } catch {}
  return null
}

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2)
let label = null
let outRoot = path.join(REPO, 'reports', 'scarlog')

for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--label' && argv[i + 1]) {
    label = argv[i + 1]
    i++
  } else if (argv[i] === '--out' && argv[i + 1]) {
    outRoot = argv[i + 1]
    i++
  } else if (argv[i] === '--help' || argv[i] === '-h') {
    console.log('usage: node plugin/tools/collect-scarlog.mjs --label <名字> [--out <目录>]')
    process.exit(0)
  } else {
    console.error('unknown argument: ' + argv[i])
    process.exit(2)
  }
}

if (!label) {
  console.error('缺 --label。两边要用不同的名字，例如 --label pcA / --label pcB')
  process.exit(2)
}

// ---------------------------------------------------------------------------
// 找最新的 scarlog
// ---------------------------------------------------------------------------
const gameDir = findGameDir()
if (gameDir === null) {
  console.error('找不到游戏目录（里面要有 state.txt）')
  process.exit(1)
}

function newestScarlog(dir) {
  // 游戏把 scarlog 放在 LogFiles/ 下，可能带子目录
  const out = []
  const walk = (d, depth) => {
    if (depth > 3) return
    let ents = []
    try {
      ents = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (/^scarlog/i.test(e.name)) {
        try {
          const st = fs.statSync(p)
          out.push({ p, mtime: st.mtimeMs, size: st.size })
        } catch {}
      }
    }
  }
  walk(dir, 0)
  out.sort((a, b) => b.mtime - a.mtime)
  return out[0] || null
}

const log = newestScarlog(path.join(gameDir, 'LogFiles'))
if (log === null) {
  console.error('LogFiles 下找不到 scarlog*。游戏跑过一局之后才会有。')
  process.exit(1)
}

const logText = fs.readFileSync(log.p, 'utf8')
const logLines = logText.split(/\r?\n/)

// ---------------------------------------------------------------------------
// 归一化：把时间戳前缀去掉，让两台机器的行可以逐行 diff
//
// 行首时间戳形如 `11:52:47.975   `。
// 只删时间戳，保留后面的全部内容（包括 tick 号，那也是要对的东西）。
// ---------------------------------------------------------------------------
function stripTime(s) {
  return s.replace(/^\s*\d{1,2}:\d{2}:\d{2}\.\d{1,3}\s+/, '')
}

const WANT = [
  /\[AI\] TGT /, // 目标解析 —— 多人验收最关键
  /\[AI\] MI APPLIED/, // 意图应用
  /\[AI\] NET /, // 广播收发
  /\[AI\] STAGE /, // 定时意图
  /\[AI\] SCAN enemy/, // 扫描节拍
  /\[AI\] CF /, // 战斗指标
  /\[AI\] VERBS registered/,
  /\[AI\] STAGES enabled/,
  /\[AI\] LOCAL RESET/,
  /\[AI\] ORDERS disabled/, // 这条现在应该再也不出现
  /\[AI\] ORDER /, // 同上 —— 细路径已移除
  /\[AI\] PLAYERLIST/,
  /\[AI\] ROSTER/,
  /NET event/,
]

const summary = []
const tgt = []
const net = []
for (const raw of logLines) {
  const line = stripTime(raw)
  if (line.trim() === '') continue
  let matched = false
  for (const re of WANT) {
    if (re.test(line)) {
      summary.push(line)
      matched = true
      break
    }
  }
  if (/\[AI\] TGT /.test(line)) tgt.push(line)
  if (/\[AI\] NET |NET event/.test(line)) net.push(line)
  if (matched) continue
}

// ---------------------------------------------------------------------------
// state.txt 的关键字段
// ---------------------------------------------------------------------------
const statePath = path.join(gameDir, 'state.txt')
let stateText = ''
try {
  stateText = fs.readFileSync(statePath, 'utf8')
} catch {}

const stateKey = []
const WANT_STATE = [
  /^tick=/,
  /^simtick=/,
  /^modver=/,
  /^slots=/,
  /^sync=/,
  /^intent=/,
  /^aip=/,
  /^control=/,
  /^selfcheck=/,
  /^matchOver=/,
  /^alerts=/,
  /^enemyKing=/,
  /^army p\d /,
  /^ourArmy=/,
  /^sqwalk /,
]
for (const raw of stateText.split(/\r?\n/)) {
  for (const re of WANT_STATE) {
    if (re.test(raw)) {
      stateKey.push(raw)
      break
    }
  }
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
const outDir = path.join(outRoot, label)
fs.mkdirSync(outDir, { recursive: true })

const meta = {
  label,
  machine: os.hostname(),
  collectedAt: new Date().toISOString(),
  gameDir,
  scarlog: log.p,
  scarlogMtime: new Date(log.mtime).toISOString(),
  scarlogBytes: log.size,
  scarlogLines: logLines.length,
  summaryLines: summary.length,
  tgtLines: tgt.length,
  netLines: net.length,
}

fs.writeFileSync(path.join(outDir, 'summary.txt'), summary.join(CRLF) + CRLF, 'utf8')
fs.writeFileSync(path.join(outDir, 'tgt.txt'), tgt.join(CRLF) + CRLF, 'utf8')
fs.writeFileSync(path.join(outDir, 'net.txt'), net.join(CRLF) + CRLF, 'utf8')
fs.writeFileSync(path.join(outDir, 'state-key.txt'), stateKey.join(CRLF) + CRLF, 'utf8')
fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + CRLF, 'utf8')

// ---------------------------------------------------------------------------
// 屏幕上打一份迷你摘要，让人不用打开文件就知道采到了什么
// ---------------------------------------------------------------------------
const pick = (re) => {
  const hit = stateKey.find((l) => re.test(l))
  return hit || '（无）'
}
console.log('大肥鱼 scarlog 采集')
console.log('  机器    ' + meta.machine)
console.log('  标签    ' + label)
console.log('  游戏目录 ' + gameDir)
console.log('  scarlog ' + path.basename(log.p) + '  ' + log.size + ' B  ' + logLines.length + ' 行')
console.log('')
console.log('  modver  ' + pick(/^modver=/))
console.log('  sync    ' + pick(/^sync=/))
console.log('  intent  ' + pick(/^intent=/))
console.log('  aip     ' + pick(/^aip=/))
console.log('  tick    ' + pick(/^tick=/))
console.log('')
console.log('  抽到 summary ' + summary.length + ' 行 / TGT ' + tgt.length + ' 行 / NET ' + net.length + ' 行')
console.log('  写到 ' + outDir)
console.log('')
console.log('  → 两台都采完之后跑：')
console.log('      node plugin/tools/compare-scarlog.mjs reports/scarlog/pcA reports/scarlog/pcB')

process.exit(0)
