#!/usr/bin/env node
// =====================================================================
// 建单位数值索引：knowledge/units-mp.json
// =====================================================================
//
// 数据源：https://data.aoe4world.com/
//   · 从游戏文件解析出来的全部单位 / 建筑 / 科技，JSON 格式
//   · 每条的 attribName 与 state.txt 里 comp= 的蓝图名【完全一致】，可直接 JOIN
//   · 开放使用但不得商用（Microsoft Game Content Usage Rules）
//
// 用法：
//   node tools/build-unit-index.mjs              # 用默认缓存目录
//   node tools/build-unit-index.mjs --refresh    # 重新下载上游数据
//   node tools/build-unit-index.mjs --src <dir>  # 指定缓存目录
//
// 缓存目录默认：<项目根>/../aoe4world-data/（和插件目录平级）
// 产出：plugin/knowledge/units-mp.json —— 只留 hp/造价/火把/关键 classes
//
// ⚠️ 上游会随版本更新。这份索引是【快照】，不会自动跟随。
//    游戏出了新 DLC / 平衡补丁之后，跑一次 --refresh 重建即可。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const UPSTREAM = {
  units: 'https://data.aoe4world.com/units/all-unified.json',
  buildings: 'https://data.aoe4world.com/buildings/all-unified.json',
}

const argv = process.argv.slice(2)
const wantRefresh = argv.includes('--refresh')
const srcIdx = argv.indexOf('--src')
const CACHE = srcIdx >= 0 && argv[srcIdx + 1]
  ? path.resolve(argv[srcIdx + 1])
  : path.resolve(ROOT, '..', 'aoe4world-data')

const OUT = path.join(ROOT, 'plugin', 'knowledge', 'units-mp.json')

// 只留这几类 —— 其余对「判断该造什么」没有帮助，留着只会把文件撑大。
const KEEP_CLASSES = new Set([
  'armored', 'heavy', 'light',
  'melee_infantry', 'ranged_infantry', 'cavalry',
  'siege', 'gunpowder', 'torch_thrower',
  'annihilation_condition',
])

const TORCH_PERIOD = 2.125 // 火把固定攻速；所有近战都是这个值（数据实测）

/** 同步取文件：没有就下载。 */
async function ensure(file, url) {
  const p = path.join(CACHE, file)
  if (fs.existsSync(p) && !wantRefresh) {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  }
  fs.mkdirSync(CACHE, { recursive: true })
  console.log(`  ↓ 下载 ${url}`)
  const t0 = Date.now()
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`)
  const text = await res.text()
  fs.writeFileSync(p, text)
  console.log(`  ✓ ${file}  ${(text.length / 1024).toFixed(0)} KB  ${Date.now() - t0} ms`)
  return JSON.parse(text)
}

function torchDamage(weapons) {
  for (const w of weapons || []) {
    const isFire = w?.type === 'fire'
    const named = /torch/i.test(String(w?.name || ''))
    if ((isFire || named) && typeof w?.damage === 'number') return w.damage
  }
  return null
}

/** 把 variations 摊平成 attribName → 精简记录。 */
function indexUnits(doc) {
  const data = doc?.data || []
  const out = {}
  let skipped = 0
  for (const it of data) {
    for (const v of it.variations || []) {
      const key = v.attribName
      if (!key) { skipped++; continue }
      const costs = v.costs || {}
      const torch = torchDamage(v.weapons)
      const rec = {}
      if (v.name) rec.n = v.name
      if (v.age != null) rec.a = v.age
      if (typeof v.hitpoints === 'number') rec.hp = v.hitpoints
      if (typeof costs.total === 'number' && costs.total > 0) rec.c = costs.total
      const sp = v.movement?.speed
      if (typeof sp === 'number') rec.sp = sp
      if (torch) rec.t = torch
      const cl = (v.classes || []).filter((c) => KEEP_CLASSES.has(c))
      if (cl.length) rec.cl = cl
      // 有 siege 类武器（投石车 / 攻城炮）就记下最高伤害，用来算真实拆楼 DPS
      const siege = (v.weapons || [])
        .filter((w) => w?.type === 'siege' && typeof w.damage === 'number')
        .map((w) => ({ d: w.damage, s: w.speed }))
      if (siege.length) rec.sg = siege.sort((x, y) => y.d - x.d)[0]
      out[key] = rec
    }
  }
  return { out, skipped, total: data.length }
}

function indexBuildings(doc) {
  const data = doc?.data || []
  const out = {}
  for (const it of data) {
    if (!it.id) continue
    const v = (it.variations || [])[0] || {}
    out[it.id] = { n: it.name, hp: v.hitpoints ?? it.hitpoints ?? null }
  }
  return out
}

const unitsDoc = await ensure('all-unified-units.json', UPSTREAM.units)
const { out: units, skipped, total } = indexUnits(unitsDoc)

// ⚠️ 别让 buildings 失败拖垮整个构建：它只用于「还要几拍拆完」的估算，
//    缺了它索引仍然可用。
let buildings = {}
try {
  const bDoc = await ensure('all-unified-buildings.json', UPSTREAM.buildings)
  buildings = indexBuildings(bDoc)
} catch (e) {
  console.warn(`  ⚠ 建筑数据拿不到（${e.message}）—— 只产出单位索引`)
}

const payload = {
  __source__: 'https://data.aoe4world.com/',
  __license__: 'Microsoft Game Content Usage Rules — 不得商用',
  __note__: '由 tools/build-unit-index.mjs 生成，不要手改。key = attribName（与 state.txt 的 comp= 一致）',
  __torchPeriod__: TORCH_PERIOD,
  units,
  buildings,
}

fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(payload), 'utf8')
const kb = (fs.statSync(OUT).size / 1024).toFixed(0)
console.log(`\n  ✓ ${path.relative(ROOT, OUT)}  ${kb} KB`)
console.log(`    单位 ${Object.keys(units).length} 条 / 建筑 ${Object.keys(buildings).length} 条`)
console.log(`    上游单位条目 ${total} 个，其中 ${skipped} 个没有 attribName（已跳过）`)
