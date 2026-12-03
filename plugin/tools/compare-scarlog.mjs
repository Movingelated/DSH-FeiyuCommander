#!/usr/bin/env node
// compare-scarlog.mjs -- 把两台机器的采集结果对起来，只看「该不该一致」的那几项。
//
// 多人局验收的核心问题只有一个：**两台机器对同一件事的理解是不是一样。**
// 具体到这一版，就是四件事：
//
//   ① modver 一致              两边版本不同，后面全部无意义
//   ② 同一个 TGT 给出相同坐标    载荷 12 字段有没有真的把 targetX/Z 带过去
//   ③ 对端真的应用了意图         MI APPLIED 出现，netApplied > 0
//   ④ 细路径确实不再出现         ORDER / ORDERS disabled 应该一行都没有
//
// 用法：
//   node plugin/tools/compare-scarlog.mjs reports/scarlog/pcA reports/scarlog/pcB
//
// 退出码：0 = 四件事全过；1 = 有对不上的；2 = 参数/文件错。

import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
if (argv.length < 2) {
  console.error('usage: node plugin/tools/compare-scarlog.mjs <dirA> <dirB>')
  process.exit(2)
}

const read = (dir, name) => {
  const p = path.join(dir, name)
  try {
    return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l !== '')
  } catch {
    return null
  }
}

const A = argv[0]
const B = argv[1]
const get = (dir) => ({
  meta: read(dir, 'meta.json'),
  summary: read(dir, 'summary.txt'),
  tgt: read(dir, 'tgt.txt'),
  net: read(dir, 'net.txt'),
  state: read(dir, 'state-key.txt'),
})
const a = get(A)
const b = get(B)

if (!a.summary || !b.summary) {
  console.error('至少一边缺 summary.txt —— 先在两台机器上各跑一次 collect-scarlog.mjs')
  process.exit(2)
}

const labelOf = (d, set) => {
  try {
    return JSON.parse(set.meta.join('')).label
  } catch {
    return path.basename(d)
  }
}
const la = labelOf(A, a)
const lb = labelOf(B, b)

function stateVal(set, re) {
  const hit = (set.state || []).find((l) => re.test(l))
  return hit || null
}

let fails = 0
const pass = (s) => console.log('  [ok  ] ' + s)
const fail = (s) => {
  console.log('  [FAIL] ' + s)
  fails++
}
const warn = (s) => console.log('  [warn] ' + s)
const info = (s) => console.log('         ' + s)

console.log('大肥鱼 两机对比')
console.log('  A = ' + la + '  (' + A + ')')
console.log('  B = ' + lb + '  (' + B + ')')
console.log('')

// ---------------------------------------------------------------------------
// ① modver
// ---------------------------------------------------------------------------
console.log('① modver')
const mvA = stateVal(a, /^modver=/)
const mvB = stateVal(b, /^modver=/)
info(la + ': ' + (mvA || '（无）'))
info(lb + ': ' + (mvB || '（无）'))
if (mvA && mvB && mvA === mvB) pass('版本一致')
else if (!mvA || !mvB) fail('有一边读不到 modver')
else fail('版本不一致 —— 两台必须同一个 modver，否则后面全部无意义')
console.log('')

// ---------------------------------------------------------------------------
// ② 同一个 TGT 的坐标
//
// 两边各取【各自最后 20 条 TGT】，按「玩家号 + kind + plan」分组，
// 对同一组比较 at= 坐标。允许有很小的差（浮点/节拍差），但不应差几十格。
// ---------------------------------------------------------------------------
console.log('② TGT 坐标（这条最关键 —— 它直接验载荷有没有把 targetX/Z 带过去）')
const parseTgt = (lines) => {
  const out = []
  for (const l of lines || []) {
    const m = /TGT p(\d+)\s+->\s+([^|]+)\|([^|]*)\|([^|]*)/.exec(l)
    if (!m) continue
    const at = /at=(-?[\d.]+),(-?[\d.]+)/.exec(l)
    out.push({
      who: m[1],
      kind: m[2].trim(),
      pos: m[3].trim(),
      plan: m[4].trim(),
      at: at ? at[1] + ',' + at[2] : null,
    })
  }
  return out
}
const tgtA = parseTgt(a.tgt)
const tgtB = parseTgt(b.tgt)
info(la + ': ' + tgtA.length + ' 条 TGT')
info(lb + ': ' + tgtB.length + ' 条 TGT')

// 找两边都有的 (who, kind, plan) 组合
const keyOf = (t) => t.who + '|' + t.kind + '|' + t.plan
const mapA = new Map()
for (const t of tgtA) mapA.set(keyOf(t), t)
const shared = []
for (const t of tgtB) {
  const k = keyOf(t)
  if (mapA.has(k)) shared.push([mapA.get(k), t])
}
if (shared.length === 0) {
  warn('两边没有共同的 (玩家, kind, plan) 组合 —— 可能只在一台机器上下过令，或对端没收到')
  info('这本身不是失败，但意味着②这一项验不到。确认指令是不是只在权威机上下的。')
} else {
  let same = 0
  let diff = 0
  for (const [x, y] of shared.slice(-6)) {
    if (x.at === null || y.at === null) continue
    const [ax, az] = x.at.split(',').map(Number)
    const [bx, bz] = y.at.split(',').map(Number)
    const d = Math.hypot(ax - bx, az - bz)
    if (d < 0.5) {
      same++
      info('  一致  p' + x.who + ' ' + x.kind + '|' + x.plan + '  at=' + x.at)
    } else {
      diff++
      info('  ✗ 不同 p' + x.who + ' ' + x.kind + '|' + x.plan +
        '   ' + la + '=' + x.at + '   ' + lb + '=' + y.at + '   差 ' + d.toFixed(1) + ' 格')
    }
  }
  if (diff === 0 && same > 0) pass('共同的 ' + same + ' 组全部坐标一致')
  else if (diff > 0) fail(diff + ' 组坐标不一致 —— 载荷里的坐标没传过去，或两边解析不同')
  else warn('共同的组合里没有可比的 at= 坐标')
}
console.log('')

// ---------------------------------------------------------------------------
// ③ 对端真的应用了
// ---------------------------------------------------------------------------
console.log('③ 意图应用（两边的 MI APPLIED / netApplied）')
const cnt = (lines, re) => (lines || []).filter((l) => re.test(l)).length
const miA = cnt(a.summary, /MI APPLIED/)
const miB = cnt(b.summary, /MI APPLIED/)
info(la + ': MI APPLIED ' + miA + ' 条')
info(lb + ': MI APPLIED ' + miB + ' 条')
const syncA = stateVal(a, /^sync=/)
const syncB = stateVal(b, /^sync=/)
info(la + ': ' + (syncA || '（无）'))
info(lb + ': ' + (syncB || '（无）'))
if (miA > 0 && miB > 0) pass('两边都在应用意图')
else if (miA > 0 || miB > 0) warn('只有一边在应用 —— 若另一边是「无本机 AI」那是正常的，否则要看 ②')
else fail('两边都没有 MI APPLIED')
console.log('')

// ---------------------------------------------------------------------------
// ④ 细路径确实没了
// ---------------------------------------------------------------------------
console.log('④ 细路径残留（应该一行都没有）')
const ordA = cnt(a.summary, /\[AI\] ORDER |ORDERS disabled/)
const ordB = cnt(b.summary, /\[AI\] ORDER |ORDERS disabled/)
info(la + ': ' + ordA + ' 行')
info(lb + ': ' + ordB + ' 行')
if (ordA === 0 && ordB === 0) pass('两边都没有 ORDER 行 —— 细路径确实移除了')
else fail('还有 ORDER 行 —— 装的不像是 v16+')
console.log('')

// ---------------------------------------------------------------------------
// 结论
// ---------------------------------------------------------------------------
console.log('──────────────────────────────────')
if (fails === 0) {
  console.log('✓ 四项全过')
} else {
  console.log('✗ ' + fails + ' 项没过 —— 看上面的细节')
}
process.exit(fails === 0 ? 0 : 1)
