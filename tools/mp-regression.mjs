#!/usr/bin/env node
/**
 * 多人版回归门禁 —— 改完插件**必须**跑这个。
 *
 * 为什么需要它：DSH 插件是单人版与多人版**唯一共用的代码**。模组是两份独立源码、
 * 两个独立 sga，物理隔离；插件却只有一个文件。所以「单人版加了个功能」和
 * 「多人版掉同步」之间只隔着一个 `sync=` 判断。
 *
 * 这套门禁把那条判断变成可执行的断言：**单机全开、多人只留 pose+gather。**
 * 任何改动让这里的红变绿或绿变红，都是在改产品契约，必须停下来想清楚。
 *
 * 用法：
 *   node tools/mp-regression.mjs                    测 live 那份插件
 *   node tools/mp-regression.mjs --plugin <path>    测指定文件
 *   node tools/mp-regression.mjs --json             机器可读
 *
 * 退出码：0 = 全部通过；1 = 有失败；2 = 环境问题（插件加载不了）
 *
 * ⚠️ 它不需要游戏、不需要网络、不写任何真实模组目录 —— 全部在临时目录里跑。
 */

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const pi = argv.indexOf('--plugin')
const pluginPath =
  pi >= 0 && argv[pi + 1]
    ? path.resolve(argv[pi + 1])
    : 'C:/Users/ZCD/.dsh/profiles/web/node_modules/@local/dsh-feiyu-commander/index.js'

// ------------------------------------------------------------------ 固定装置

/** 一份单机局的 state.txt —— 注意 sync= 是唯一的分流开关 */
const STATE_SOLO = `tick=100
simtick=800
modver=22
sync=single-player (intent applied locally)
p1 enemy byzantine age=1 F2000 W2050 G1000 S800 vill=6 mil=1 bld=1 hp=200
   bldg town_center=1 house=3 barracks=0 archery_range=0
p2 ours chinese age=1 F1280 W1180 G1201 S970 vill=11 mil=14 bld=6 hp=1240
   bldg town_center=1 house=3 barracks=2 archery_range=1
`

/** 一份多人局的 state.txt —— 同样的内容，只有 sync= 不同 */
const STATE_MP = STATE_SOLO.replace(
  'sync=single-player (intent applied locally)',
  'sync=multiplayer role=authority net=ok',
)

/** 一份没有 bldg 行的 state.txt —— 模拟「多人版模组不写这行」 */
const STATE_NO_BLDG = `tick=100
simtick=800
modver=47
sync=multiplayer role=authority net=ok
p2 ours chinese age=1 F1280 W1180 G1201 S970 vill=11 mil=14 bld=6 hp=1240
`

const GATHER = { food: 0.45, wood: 0.34, gold: 0.2, stone: 0.01 }

// ------------------------------------------------------------------ 断言表

/**
 * 每条：{ name, mode, args, expect }
 *   mode   = 'solo' | 'mp'
 *   expect = 'allow' | 'deny'
 *
 * 这张表就是产品的能力契约。改它 = 改契约。
 */
const CASES = [
  // ---- 单机：全部放行（单机没有对端，不可能分叉）----
  { name: '单机 · pose + gather', mode: 'solo', args: { pose: 'economy', gather: GATHER }, expect: 'allow' },
  { name: '单机 · build', mode: 'solo', args: { build: { production: 1.3 } }, expect: 'allow' },
  { name: '单机 · buildPhase', mode: 'solo', args: { buildPhase: 'army' }, expect: 'allow' },
  { name: '单机 · abilities', mode: 'solo', args: { abilities: { monk_conversion: -1 } }, expect: 'allow' },
  {
    name: '单机 · target',
    mode: 'solo',
    args: { targetKind: 'point', targetX: -100, targetZ: 150, targetPlan: 'Attack' },
    expect: 'allow',
  },
  {
    name: '单机 · command（直接排单，v1002 新增）',
    mode: 'solo',
    args: { command: { action: 'train', arg: 'unit_workshop_ram_3_eng' } },
    expect: 'allow',
  },

  // ---- 多人：只留 pose + gather ----
  { name: '多人 · pose + gather', mode: 'mp', args: { pose: 'economy', gather: GATHER }, expect: 'allow' },
  { name: '多人 · build', mode: 'mp', args: { build: { production: 1.3 } }, expect: 'deny' },
  { name: '多人 · buildPhase', mode: 'mp', args: { buildPhase: 'army' }, expect: 'deny' },
  { name: '多人 · abilities', mode: 'mp', args: { abilities: { monk_conversion: -1 } }, expect: 'deny' },
  { name: '多人 · target', mode: 'mp', args: { targetKind: 'point', targetX: -100, targetZ: 150 }, expect: 'deny' },
  {
    name: '多人 · command（LocalCommand，必拒）',
    mode: 'mp',
    args: { command: { action: 'train', arg: 'unit_workshop_ram_3_eng' } },
    expect: 'deny',
  },
]

// ------------------------------------------------------------------ 运行

const results = []
let tmpRoot = null

const cleanup = () => {
  if (tmpRoot) {
    try {
      rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉不影响结论 */
    }
  }
}
process.on('exit', cleanup)
process.on('SIGINT', () => {
  cleanup()
  process.exit(130)
})

async function loadPlugin() {
  let mod
  try {
    mod = await import(pathToFileURL(pluginPath).href)
  } catch (e) {
    console.error(`✗ 加载插件失败：${String(e?.message ?? e)}`)
    console.error(`  路径：${pluginPath}`)
    process.exit(2)
  }
  if (typeof mod.apply !== 'function') {
    console.error('✗ 插件没有导出 apply()')
    process.exit(2)
  }
  return mod
}

/** 用给定 state.txt 起一个隔离的运行环境，返回 feiyu_intent 工具 */
async function makeTool(mod, stateText, label) {
  const dir = path.join(tmpRoot, label)
  writeFileSync(path.join(dir, 'state.txt'), stateText, 'utf8')
  const tools = []
  const ctx = {
    tools: { register: (d) => (tools.push(d), () => {}) },
    get: () => undefined,
    on: () => {},
    effect: () => () => {},
  }
  mod.apply(ctx, {
    gameDir: dir,
    reportsDir: path.join(dir, 'reports'),
    doctrineLibPath: path.join(dir, 'doctrine.json'),
    wakePollSec: 0, // 关掉轮询，别让定时器拖住进程
    autoCurate: false,
  })
  const tool = tools.find((t) => t.name === 'feiyu_intent')
  if (!tool) {
    console.error('✗ 插件没有注册 feiyu_intent')
    process.exit(2)
  }
  return tool
}

async function main() {
  const { mkdirSync } = await import('node:fs')
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'feiyu-mp-reg-'))
  for (const d of ['solo', 'mp', 'nobldg']) mkdirSync(path.join(tmpRoot, d), { recursive: true })

  const mod = await loadPlugin()
  const toolSolo = await makeTool(mod, STATE_SOLO, 'solo')
  const toolMp = await makeTool(mod, STATE_MP, 'mp')
  const exec = { agent: { id: 'mp-regression' } }

  for (const c of CASES) {
    const tool = c.mode === 'solo' ? toolSolo : toolMp
    let r
    try {
      r = await tool.execute({ player: 2, dryRun: true, ...c.args }, exec)
    } catch (e) {
      results.push({ ...c, actual: 'throw', detail: String(e?.message ?? e), pass: false })
      continue
    }
    const allowed = r?.ok === true
    const actual = allowed ? 'allow' : 'deny'
    results.push({
      ...c,
      actual,
      detail: allowed ? '' : String((r?.errors || [])[0] || '').slice(0, 120),
      pass: actual === c.expect,
    })
  }

  // ---- 解析层：bldg 行有没有被正确读进来 ----
  const { parseState } = mod
  if (typeof parseState === 'function') {
    const withBldg = parseState(STATE_SOLO)
    const noBldg = parseState(STATE_NO_BLDG)
    const p2 = withBldg.players.find((p) => p.player === 2)
    const n2 = noBldg.players.find((p) => p.player === 2)
    results.push({
      name: '解析 · bldg 行 → buildingDetail',
      expect: 'allow',
      actual: p2?.buildingDetail?.barracks === 2 ? 'allow' : 'deny',
      detail: JSON.stringify(p2?.buildingDetail ?? null),
      pass: p2?.buildingDetail?.barracks === 2 && p2?.buildingDetail?.house === 3,
    })
    results.push({
      name: '解析 · 没有 bldg 行 → null（多人模组不写这行）',
      expect: 'allow',
      actual: n2 && n2.buildingDetail === null ? 'allow' : 'deny',
      detail: JSON.stringify(n2?.buildingDetail ?? 'undefined'),
      pass: n2 !== undefined && n2.buildingDetail === null,
    })
  }

  const failed = results.filter((r) => !r.pass)

  if (asJson) {
    console.log(JSON.stringify({ pluginPath, total: results.length, failed: failed.length, results }, null, 2))
  } else {
    console.log(`插件：${pluginPath}\n`)
    console.log('  ' + '用例'.padEnd(42) + '期望     实际     结果')
    console.log('  ' + '─'.repeat(72))
    for (const r of results) {
      const mark = r.pass ? '✓' : '✗'
      console.log(
        `  ${r.name.padEnd(42)}${r.expect.padEnd(9)}${r.actual.padEnd(9)}${mark}` +
          (r.pass || !r.detail ? '' : `\n      → ${r.detail}`),
      )
    }
    console.log('')
    if (failed.length === 0) {
      console.log(`✓ 全部通过（${results.length} 条）—— 多人版能力契约未变`)
    } else {
      console.log(`✗ ${failed.length} / ${results.length} 条失败 —— 不要发布这个版本`)
      console.log('')
      console.log('  失败的用例说明产品契约变了。如果这是有意的：')
      console.log('    · 先想清楚「多人局会不会因此分叉」')
      console.log('    · 再更新本文件的 CASES 表，并在提交信息里写明理由')
    }
  }

  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('✗ 门禁自己崩了：' + String(e?.stack ?? e))
  process.exit(2)
})
