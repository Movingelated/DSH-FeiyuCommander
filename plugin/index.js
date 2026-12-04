// 大肥鱼指挥官 — DSH Host 插件
//
// ⚠️ 本文件**只 import Node 内置模块**。这不是洁癖：本地链接安装的插件目录没有
//    node_modules，`import z from '@deepseek-ai/schemastery'` 会直接 ERR_MODULE_NOT_FOUND
//    让整个插件激活失败。schemastery 改为探测式加载，defineTool/jsonOutput 本地自实现。
import { createRequire } from 'node:module'
import path from 'node:path'
import os from 'node:os'
import { readFile, writeFile, readdir, stat, mkdir, copyFile, unlink } from 'node:fs/promises'
// readKnownDocumentsDir() 要跑 `reg query` 去读 Windows 的 Personal 已知文件夹 ——
// 那是唯一能跟上「Documents 被重定向到 D 盘」的探测方式。
// 这里以前漏了 import：execFileSync 是 undefined，每次调用抛 ReferenceError，
// 又被自己的 try/catch 吞掉 —— 于是那条分支【永远】走不到，游戏目录只能靠
// OneDrive / %USERPROFILE% 兜底。静默失败，没有任何日志。
import { execFileSync } from 'node:child_process'
// detectGameDir() 用同步 fs 探测候选目录（fsExistsSync / fsReaddirSync）。
// 这里以前漏了 fsSync 的 import：exists() 每次抛 ReferenceError、被自己的
// try/catch 吞掉、恒返回 false —— 于是「先找带 state.txt 的」「再找存在的」
// 两轮探测都永不命中，函数退化成 return candidates[最后一个]。
// 在 Documents 被重定向到别的盘、或被 OneDrive 接管的机器上，那就是个不存在的
// 目录，于是 state.txt / strategy_pN.txt / orders_pN.txt / 战报 / 战法库全部落错
// 地方，而现象是「工具能调、返回空」，不报错。
// 这是 execFileSync 那次的孪生兄弟，就隔壁两行。
// readFileSync：单位数值表在 parseState 里用（parseState 是同步的，不能 await）。
// 见下方 UNIT_DATA_URL 那段。
import { existsSync as fsExistsSync, readdirSync as fsReaddirSync, readFileSync as fsReadFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 本文件所在目录。不能用 import.meta.url 的 pathname —— 中文目录会被 URL 编码成 %E6%9D%82… */
const HERE = path.dirname(fileURLToPath(import.meta.url))

// =====================================================================
// 单位数值表 —— 数据源 https://data.aoe4world.com/
// =====================================================================
//
// 那份数据从游戏文件解析出来，JSON 格式，覆盖全部单位 / 建筑 / 科技：
//   · 单位的 hp / 造价 / 武器（含火把伤害）/ 护甲 / classes
//   · 每条的 `attribName` 与 state.txt 里 `comp=` 的蓝图名【完全一致】，
//     可以直接 JOIN。例：unit_earlsguard_4_lan → pbgid 5000081、hp 180、造价 110。
//
// 常用端点（2026-12-04 验证可用）：
//   https://data.aoe4world.com/units/all-unified.json
//   https://data.aoe4world.com/buildings/all-unified.json
//   https://data.aoe4world.com/units/<civ>/<id>.json      ← civ 代号不是文明全名
//
// 本插件只读【本地索引】knowledge/units-mp.json（1107 个单位，147 KB），
// 不联网、不重新分发原始数据。索引由 tools/build-unit-index.mjs 从上游生成。
//
// 为什么值得引进来 —— comp= 原本只是一串「蓝图名:数量」，指挥官看不出：
//   ① 这个兵多少血、多少资源（判断「该不该继续造」）
//   ② 它能不能拆建筑 —— **弓兵的火把伤害是 0**，而所有近战都是 10 dmg / 2.125s。
//      这是「兵力碾压却拆不完」的根因（2026-12-03 三局真机联机的实测）。
//
// ⚠️ 许可：数据开放使用但不得商用（Microsoft Game Content Usage Rules）。
//    本项目只做离线读取 + 本地索引。
const UNIT_DATA_URL = 'https://data.aoe4world.com/'
const UNIT_INDEX_PATH = path.join(HERE, 'knowledge', 'units-mp.json')

// 火把（拆建筑）的固定参数来自数据：所有近战都是 10 dmg / 2.125s ≈ 4.7 DPS。
// 攻城器走 siege 类武器，数值各不相同，所以逐条从索引读。
const TORCH_DPS_FALLBACK = 10 / 2.125

let __unitIndex = null
let __unitIndexLoaded = false
/** 同步加载单位索引。没有文件就返回 null —— 调用方退回旧行为，不报错。 */
function getUnitIndex() {
  if (__unitIndexLoaded) return __unitIndex
  __unitIndexLoaded = true
  try {
    __unitIndex = JSON.parse(fsReadFileSync(UNIT_INDEX_PATH, 'utf8'))
  } catch {
    // 索引缺失 / 损坏：不抛错。缺了它就是少一个增强字段，核心判据不依赖它。
    __unitIndex = null
  }
  return __unitIndex
}

/**
 * 《帝国时代 IV》的用户数据目录 —— **必须按当前用户推算，不能写死**。
 *
 * 真正的「文档」目录未必是 %USERPROFILE%\Documents：用户可能把它重定向到 D 盘，
 * 也可能被 OneDrive 接管。所以按可靠性依次探测：
 *   ① Windows 注册表的 Personal 已知文件夹（最准，含重定向）
 *   ② OneDrive\Documents（OneDrive 接管时）
 *   ③ %USERPROFILE%\Documents（兜底）
 * 命中判据：该目录下存在 state.txt 或 feiyu_wake.txt，否则只要目录存在也认。
 */
function readKnownDocumentsDir() {
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Personal'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000 },
    )
    const m = /Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(String(out))
    if (m) {
      const raw = m[1].trim()
      // REG_EXPAND_SZ 里可能是 %USERPROFILE%\Documents 这种待展开形式
      return raw.replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? process.env[name.toUpperCase()] ?? '')
    }
  } catch {
    /* reg 不可用：交给下面的候选 */
  }
  return ''
}

const GAME_SUBPATH = path.join('My Games', 'Age of Empires IV')

/** 依次探测候选，返回第一个看起来是 AoE4 用户数据目录的路径。 */
export function detectGameDir() {
  const docs = readKnownDocumentsDir()
  const candidates = []
  if (docs) candidates.push(path.join(docs, GAME_SUBPATH))
  candidates.push(path.join(os.homedir(), 'OneDrive', 'Documents', GAME_SUBPATH))
  candidates.push(path.join(os.homedir(), 'Documents', GAME_SUBPATH))
  // 少数机器的 OneDrive 在 OneDrive - 组织名下
  try {
    for (const d of fsReaddirSync(os.homedir())) {
      if (/^OneDrive/i.test(d)) candidates.push(path.join(os.homedir(), d, 'Documents', GAME_SUBPATH))
    }
  } catch (e) {
    // 没有 OneDrive 目录是正常的；但如果这里是 ReferenceError 之类的编程错误，
    // 静默吞掉就会把整段探测降级成瞎猜（这个坑已经踩过两次）。
    if (e && e.name === 'ReferenceError') {
      console.warn('[feiyu] OneDrive 目录探测失败（编程错误，不是环境问题）: ' + e.message)
    }
  }
  const exists = (p) => {
    try {
      return fsExistsSync(p)
    } catch (e) {
      if (e && e.name === 'ReferenceError') {
        console.warn('[feiyu] 目录探测失败（编程错误）: ' + e.message)
      }
      return false
    }
  }
  // 先找带 state.txt 的（真正跑过对局），再退而求其次找任意存在的
  for (const c of candidates) if (exists(path.join(c, 'state.txt'))) return c
  for (const c of candidates) if (exists(c)) return c
  return candidates[candidates.length - 1] || path.join(os.homedir(), 'Documents', GAME_SUBPATH)
}



export const name = 'feiyu-commander'

// workflowEngine 用**可选**读取（ctx.get），不放进 inject：它是硬依赖时本插件会一直
// 停在 pending（waiting for service: workflowEngine），整个插件都激活不了。
// 只有 feiyu_mission 真正需要它，缺了就让那一个工具报错，其余两个照常可用。
export const inject = ['tools']

// ------------------------------------------------------------------ schemastery（探测式加载）
// 本机存在两份同名 schemastery（dsh 自带的 + profile 里的），是**不同的模块实例**。
// DSH 投影配置 schema 时按实例识别，喂错实例会被判定 status: absent —— 表现就是
// 设置页拿不到本插件的配置。所以必须**优先从 dsh 入口（process.argv[1]）解析**。
function loadSchemastery() {
  const bases = []
  const entry = String(process.argv[1] ?? '')
  if (entry) bases.push(entry)
  const at = entry.lastIndexOf('node_modules')
  if (at > 0) bases.push(path.join(entry.slice(0, at + 'node_modules'.length), 'index.js'))
  const profileDir = String(process.env.DSH_PROFILE_DIR ?? '').trim()
  if (profileDir) bases.push(path.join(profileDir, 'index.js'))
  const home = String(process.env.DSH_HOME ?? '').trim()
  const profName = String(process.env.DSH_PROFILE ?? '').trim()
  if (home && profName) bases.push(path.join(home, 'profiles', profName, 'index.js'))
  for (const base of bases) {
    try {
      const mod = createRequire(base)('@deepseek-ai/schemastery')
      if (mod && typeof mod.object === 'function') return mod
      if (mod?.default && typeof mod.default.object === 'function') return mod.default
    } catch {
      /* 换下一个基准 */
    }
  }
  return null
}

const z = loadSchemastery()

/**
 * 只有 .volatile() 的字段才会被投影成设置页里的可编辑表单。
 * 不同 schemastery 版本可能没有这个方法，缺了就退化成普通字段（设置页拿不到，
 * 但我们代码读到的值仍然有效），不能让整个插件因此激活失败。
 */
const vol = (schema) => (schema && typeof schema.volatile === 'function' ? schema.volatile() : schema)

/** 只有 .volatile() 的字段才会被投影成设置页里的可编辑表单。 */
export const Config = z
  ? z.object({
      // 留空 = 自动检测（注册表 Personal → OneDrive → %USERPROFILE%\Documents）
      gameDir: vol(z.string().default('')),
      reportsDir: vol(z.string().default('')),
      // 战法库容量安全阀。库会随对局增加而变大，这是特性不是问题 ——
      // 满了应当调高这个值，而不是删掉战法。
      maxStrategyLessons: vol(z.number().default(60)),
      warPaceSec: vol(z.number().default(10)),
      devPaceSec: vol(z.number().default(20)),
      auditPaceSec: vol(z.number().default(60)),
      // 对局开局要唤醒哪些会话。**空 = 回退到「最近调用过 feiyu_* 工具的会话」**。
      // 必须能显式指定：否则一局开始时，唤醒消息没有确定的接收者。
      // 会话 id 从 feiyu_status 返回的 thisSession 抄过来。
      ...(z && typeof z.array === 'function' ? { wakeSessions: vol(z.array(z.string()).default([])) } : {}),
      // 插件内置的 wake 文件轮询间隔（秒）。0 = 不在插件里监听（改用 watch-match.ps1 通道 A）。
      wakePollSec: vol(z.number().default(15)),
      // 一局结束时自动归档战报（免手动调 feiyu_curate）
      autoCurate: vol(z.boolean().default(true)),
      // 多 AI 同时接管：允许 playerIndex 传数组
      maxDrivenAI: vol(z.number().default(4)),
      // 战法库 JSON 路径。留空 = <游戏目录>\feiyu-strategy.json
      doctrineLibPath: vol(z.string().default('')),
    })
  : undefined

const DEFAULTS = {
  gameDir: '',
  reportsDir: '',
  maxStrategyLessons: 60,
  warPaceSec: 10,
  devPaceSec: 20,
  auditPaceSec: 60,
  wakeSessions: [],
  wakePollSec: 15,
  autoCurate: true,
  maxDrivenAI: 4,
  doctrineLibPath: '',
}

/** volatile 字段是活引用（.get()），普通字段就是普通值。 */
function deref(v) {
  return v !== null && typeof v === 'object' && typeof v.get === 'function' ? v.get() : v
}
function pick(config, key) {
  const v = deref(config?.[key])
  return v === undefined || v === null || v === '' ? DEFAULTS[key] : v
}

// ------------------------------------------------------------------ 工具定义（自带，无外部依赖）
function specToJsonSchema(parameters) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(parameters ?? {})) {
    const s = spec ?? {}
    const node = { type: s.type ?? 'string' }
    if (s.type === 'number' || s.type === 'integer') node.type = 'number'
    if (Array.isArray(s.enum) && s.enum.length > 0) node.enum = s.enum
    if (s.description) node.description = s.description
    if (s.default !== undefined) node.default = s.default
    // 嵌套对象：**只有显式写了 nested:true 的参数才展开 properties**。
    // feiyu_intent 的 gather / build 是「自由对象 + 在 description 里写形状」的历史约定，
    // 这里不去动它们（展开等于顺手改了别的工具对外的 schema）。
    if (s.nested === true && s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)) {
      const sub = specToJsonSchema(s.properties)
      node.type = 'object'
      node.properties = sub.properties
      if (sub.required) node.required = sub.required
    }
    properties[key] = node
    if (s.required === true) required.push(key)
  }
  const schema = { type: 'object', properties }
  if (required.length > 0) schema.required = required
  // 刻意不设 additionalProperties:false —— 与 DSH 官方转换器一致。模型常会多带字段，
  // 严格校验会在进入我们代码之前就失败，看起来像"工具坏了"。
  return schema
}

/** 让结果一定是可无损序列化的 JSON（undefined→null，孤立代理项剔除）。 */
function jsonSafe(value) {
  if (value === undefined || value === null) return null
  const t = typeof value
  if (t === 'number') return Number.isFinite(value) ? value : null
  if (t === 'boolean') return value
  if (t === 'string')
    return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
  if (Array.isArray(value)) return value.map(jsonSafe)
  if (t === 'object') {
    const out = {}
    for (const k of Object.keys(value)) out[k] = jsonSafe(value[k])
    return out
  }
  return null
}

function jsonOutput() {
  return {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }],
  }
}

function defineTool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: specToJsonSchema(options.parameters),
    output: options.output,
    async execute(args, exec) {
      // 任何工具都不许把异常抛出去：未处理的 Promise 拒绝会让 Node 直接结束进程。
      try {
        return jsonSafe(await options.execute(args ?? {}, exec))
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e), tool: options.name }
      }
    },
  }
}

// ------------------------------------------------------------------ state.txt 解析
const PLAYER_RE =
  /^p(\d+)\s+(\S+)\s+(\S+)\s+age=(\S+)\s+F(\S+)\s+W(\S+)\s+G(\S+)\s+S(\S+)\s+vill=(\d+)\s+mil=(\d+)\s+bld=(\d+)\s+hp=(\d+)/

// ------------------------------------------------------------------ 敌方军队采样（趋势 / 预判）
//
// 为什么需要这一层：意图文件每 1 拍（= 5 秒）应用一次，观察也是每 1 拍刷新。于是
// 指挥官读到的是**至少 5 秒前**的快照，写出的指令**5~10 秒后**才生效 —— 中间约 10 秒的空档。
// 骑兵 8 秒能跑 40 格，一场遭遇战 15~30 秒打完，所以这 10 秒正好盖住一次小规模交战。
// 要把「快照」变成「趋势」，唯一需要的原料是连续采样 state.txt 里的
// `army pN n= at=x,z distToOurTC=`（模组每拍由 AI_ScanEnemy 重写一次）。
//
// 三条判据（都是踩过或算过的坑，别改）：
//   ① **按 tick= 判断新旧，不看文件 mtime。** 同一个 tick 读两次拿到的是同一份数据；
//      若照常推样本，速度会算成 0 —— 那是在谎报「敌人静止」，比 null 危险得多。
//   ② 采样间隔 < 2 秒不算速度（整数格量化 + 质心抖动会淹没信号），等下一次。
//   ③ 坐标跳变（传送 / at= 变成垃圾 / 读到了上一局的快照）必须**重置**缓冲，否则会算出
//      几百格/秒的速度，再把部队派到地图外面去。
const ARMY_LINE_RE = /^army p(\d+)\s+(.*)$/
const ARMY_AT_RE = /\bat=(-?[\d.]+)\s*,\s*(-?[\d.]+)/
const ARMY_N_RE = /\bn=(\d+)/
const ARMY_DIST_RE = /\bdistToOurTC=(-?\d+(?:\.\d+)?)/
// 只留最近 5 次采样。再多也不会更准：5 拍 = 25 秒的窗口已经比大多数遭遇战更长。
const ARMY_MAX_SAMPLES = 5
// 采样间隔下限（秒）。
const ARMY_MIN_WINDOW_SEC = 2
// 部队质心不可能这么快：state.txt 里最快的兵 spd=7.50 格/秒，混合编队的质心只会更慢。
// 超了说明「不是同一支军队在动」（传送 / at= 变垃圾 / 读到了旧快照）。
const ARMY_JUMP_GPS = 15
const ARMY_JUMP_MIN_GRID = 25
// 「正在接近」的最小径向速度（格/秒）。0.2 格/秒 = 每拍 1 格。
const ETA_MIN_CLOSING_GPS = 0.2
// 质心速度快于最快兵种时给一条说明 —— 这种数字通常来自两条战线来回跳，不是真推进。
const ARMY_FAST_GPS = 8
//
// ARMY_TRACK 是**模块级**的：读 state.txt 的几个入口（feiyu_status / feiyu_doctrine /
// feiyu_mission / 自动归档的 5 秒轮询）喂的都是同一个文件，共享同一份缓冲才攒得出趋势。
// 结构：player -> { samples: [{ tick, tMs, x, z, dist, count, mil, bld }] }
const ARMY_TRACK = new Map()
let ARMY_LAST_FILE_TICK = null

// ---- 本局起手资源 ----
//
// 2026-12-01 查出的真正根因：`deriveSituations` 里的 resource_hoarding 是
// 【此刻食物 > 800】，跟起手资源一个字节关系都没有。而「起始资源 5 万时别造
// 村民」那条战法（str_075）的 situation 正好是 resource_hoarding —— 于是标准
// 局只要食物过 800（太容易了），一条 5 万专用战法就以 10.25/10.5 排第一。
// 实测：2026-12-01 三局全从开局就落后，而 exp-attackmove-20261201 的
// doctrine.json 里 str_075 确实拿了 10.3 分排第一。
//
// 修法：记住本局【第一次观测到】的资源，据此派生 high_start_resources；
// 再把 str_075 的 situation 改成那个标签。两边都不动的话，光加标签没用
// （没有东西产出它），光改 tags 也没用（str_075 的 +4 还在）。
//
// 换局判定沿用 ARMY_TRACK 的口径：tick 回退就是新的一局。
const START_RES = { key: null, food: null, wood: null, gold: null, stone: null }

// 起手资源到了这个量级才算「高档起手」。
// 依据：str_075 的判据是「起手 ≥ 1 万」，而那局的实测起手约 5 万。
// 10000 落在两者之间，且远高于标准局开局（几百）。
const HIGH_START_FOOD = 10000

// ---- 提前量（feiyu_intent 的 leadSeconds）的两个硬上限 ----
//
// 上限 60 秒：骑兵 7.5 格/秒 × 60 = 450 格，已经超过大多数交战的纵深；再往前不是预判
// 而是许愿（敌人在 1 分钟内换目标太正常了）。
const LEAD_MAX_SEC = 60
// 速度数据最多能有多旧。模组每拍（5 秒）重写一次 army 行，30 秒 = 6 拍没更新，
// 那时候「敌人朝哪走」已经不配当预判依据了 —— 宁可报「过期」，也不要拿旧速度下命令。
const LEAD_MAX_AGE_SEC = 30

// ---- 确定性应用时刻（apply_at_tick）：LEAD 常量与量纲 ----
//
// 为什么需要它：意图「什么时候生效」以前挂在模组自己的 `_local.tick` 上 —— 那是**每台
// 机器各自的计数器**，不是模拟 tick。于是同一个 simtick 上两端应用了不同内容（2026-12-01
// 实测 v17，两人+两 AI，两端 modver/MD5 完全一致）：
//
//     对端  MI APPLIED p3 ...|economy|none|...      simtick=560
//     本机  MI APPLIED p2 ...|point|300|200|Move    simtick=560   ← 同一拍，内容不同
//     ⇒ 锁步分叉 → C06T09R09X-01
//
// 模组侧早就有 `apply_at_tick` 的解析与门控（`AI_SimTick() < it.applyAtTick` 就等，
// 量纲是模拟 tick、量纲正确），但插件以前从不写这个字段 ⇒ 它恒为 nil ⇒ 门控恒放行。
// 单机路径没有广播，只有插件写的那一份能让门控生效，所以要由插件来写。
//
// LEAD = 80 simtick 的推导：
//   1 mod tick = 5 秒 = 40 simtick；
//   state.txt **每 1 mod tick 才刷新一次**
//   ⇒ 插件读到的 simtick 最多滞后 40 simtick；
//   ⇒ LEAD 必须 > 40 + 广播延迟（实测 < 8），下界约 48；
//      取 80（= 10 秒）才剩下 ≥ 40 simtick（5 秒）的有效提前量。
//      比 48 小就会把锚点写到过去 —— 门控当场放行，等于没写。
const APPLY_AT_LEAD_SIMTICK = 80
// 引擎 8 simtick/秒（模组实测：1 mod tick = 40 simtick = 5 秒）。
const SIMTICK_PER_SEC = 8
// 上面那个 LEAD 换算成秒，只用于「约 N 秒后生效」这种给人看的话。
const APPLY_AT_LEAD_SEC = APPLY_AT_LEAD_SIMTICK / SIMTICK_PER_SEC // = 10

const round1 = (v) => Math.round(v * 10) / 10
const round2 = (v) => Math.round(v * 100) / 100

/** 清空敌方军队采样缓冲。只给自测用，正常运行不需要（换局时 tick 回退会自动重置）。 */
export function resetArmyTrend() {
  ARMY_TRACK.clear()
  ARMY_LAST_FILE_TICK = null
}

/**
 * 把整条缓冲算成一个玩家可读的趋势。**每一个 null 都带理由** —— 这是本项目的头号教训：
 * 静默的 null 会被下游当成 0 用。
 *
 * @param {number} pid 引擎玩家编号
 * @param {Array} samples 该玩家的采样（时间升序）
 * @param {number} nowMs 当前墙钟（毫秒）
 */
function armyTrendOf(pid, samples, nowMs) {
  const S = Array.isArray(samples) ? samples : []
  const last = S.length > 0 ? S[S.length - 1] : null
  const out = {
    player: pid,
    // 'ok' | 'warming-up' | 'interval-too-short' | 'no-data'
    status: 'ok',
    count: last ? last.count : null,
    position: last && Number.isFinite(last.x) ? { x: last.x, z: last.z } : null,
    distToOurTC: last ? last.dist : null,
    sampleCount: S.length,
    lastTick: last ? last.tick : null,
    sampleAgeSec: last ? round1(Math.max(0, (nowMs - last.tMs) / 1000)) : null,
    windowSec: S.length > 1 ? round1((last.tMs - S[0].tMs) / 1000) : 0,
    // 格/秒（世界坐标系；x/z 是分量，speed 是模长）。null = 还没攒够样本。
    velocity: null,
    velocityReason: null,
    // 秒。null = 正在远离 / 距离没变 / 没有 distToOurTC（理由见 etaReason）。
    etaToOurTC: null,
    etaReason: null,
    // 格/秒，distToOurTC 每秒缩短多少；> 0 表示正在接近。
    approachSpeedGps: null,
    // 单位/分钟。军队人数 / 建筑数每分钟增减多少。
    milPerMin: null,
    bldPerMin: null,
    note: null,
  }
  if (!last) {
    out.status = 'no-data'
    out.velocityReason = '这个玩家没有任何采样'
    out.etaReason = '没有采样'
    return out
  }
  if (S.length < 2) {
    out.status = 'warming-up'
    out.velocityReason =
      `warming up：只有 1 次采样（tick=${last.tick}）。速度不能从 0 算 —— ` +
      `等下一次采样（间隔 ≥ ${ARMY_MIN_WINDOW_SEC} 秒）再读一次就有速度了。`
    out.etaReason = out.velocityReason
    return out
  }
  const first = S[0]
  const windowSec = (last.tMs - first.tMs) / 1000
  if (windowSec < ARMY_MIN_WINDOW_SEC) {
    out.status = 'interval-too-short'
    const why =
      `两次采样只隔了 ${round1(windowSec)} 秒（< ${ARMY_MIN_WINDOW_SEC} 秒），` +
      `整数格量化 + 质心抖动会淹没信号 —— 等下一次采样。`
    out.velocityReason = why
    out.etaReason = why
    return out
  }

  const vx = (last.x - first.x) / windowSec
  const vz = (last.z - first.z) / windowSec
  const speed = Math.hypot(vx, vz)
  out.velocity = {
    x: round2(vx),
    z: round2(vz),
    speed: round2(speed),
    unit: 'grid/sec',
    baseTick: first.tick,
    headTick: last.tick,
  }
  if (speed > ARMY_FAST_GPS) {
    out.note =
      `质心速度 ${round2(speed)} 格/秒 快过最快的兵种（7.5 格/秒）—— 通常说明这个玩家的部队` +
      `分散在两条战线上来回跳，不是真在推进。当趋势看，别当精确速度用。`
  }

  // ---- 产能趋势：军队人数 / 建筑数每分钟的变化率 ----
  const windowMin = windowSec / 60
  const delta = (k) => {
    const a = first[k]
    const b = last[k]
    return Number.isFinite(a) && Number.isFinite(b) ? b - a : null
  }
  const dMil = delta('mil')
  const dBld = delta('bld')
  if (dMil !== null) out.milPerMin = round1(dMil / windowMin)
  if (dBld !== null) out.bldPerMin = round1(dBld / windowMin)

  // ---- 到我方 TC 的预计时间 ----
  //
  // 用**径向**数据（distToOurTC 的收缩速度）外推，而不是拿速度向量去投影：
  // 我们没有我方 TC 的坐标（state.txt 只给距离，不给位置），所以沿速度方向投影是做不到的。
  // 距离是实测值，收缩速度就是「沿速度方向接近我们」的那一分量，够用且不会编数。
  const d0 = first.dist
  const d1 = last.dist
  // d1 允许是 0（军队已经压到我方 TC 上）—— 那要给的 eta 就是 0，不是「算不出来」。
  // 负数是模组的「未知」哨兵（-1），必须排除。
  if (Number.isFinite(d0) && Number.isFinite(d1) && d0 > 0 && d1 >= 0) {
    const closing = (d0 - d1) / windowSec // 格/秒，> 0 = 正在接近
    out.approachSpeedGps = round2(closing)
    if (closing >= ETA_MIN_CLOSING_GPS) {
      out.etaToOurTC = round1(d1 / closing)
    } else if (closing <= -ETA_MIN_CLOSING_GPS) {
      out.etaReason =
        `正在远离我方 TC（distToOurTC ${d0} → ${d1}，${round2(-closing)} 格/秒）—— ` +
        `按约定给 null，不编一个假的到达时间。`
    } else {
      out.etaReason =
        `距离基本没变（distToOurTC ${d0} → ${d1}，${round2(closing)} 格/秒）—— 没有「预计到达」可言。`
    }
  } else {
    out.etaReason =
      'army 行没有可用的 distToOurTC（模组在未知时写 -1），算不出到我方 TC 的时间。'
  }
  return out
}

/**
 * 把这一次读到的 army 采样写进环形缓冲，并算出趋势。**会改模块级 ARMY_TRACK**。
 *
 * @param {object} armyByPlayer parseState 解析出的 army 行
 * @param {Array} players      parseState 解析出的玩家列表（取 mil / bld）
 * @param {number|null} tick   state.txt 的 tick 字段 —— 新旧判据**只认它**
 * @param {number} nowMs       当前墙钟
 */
function sampleArmyTrend(armyByPlayer, players, tick, nowMs) {
  // ⚠️ players[] 里的字段叫 military / buildings（parseState 的既有命名），不是 mil / bld ——
  //    state.txt 的行文是 `mil=` / `bld=`，但对象上沿用了更早的长名字。这里两个都认。
  const num = (p, a, b) => {
    const v = Number.isFinite(p?.[a]) ? p[a] : p?.[b]
    return Number.isFinite(v) ? v : null
  }
  const milOf = new Map((players || []).map((p) => [p.player, num(p, 'military', 'mil')]))
  const bldOf = new Map((players || []).map((p) => [p.player, num(p, 'buildings', 'bld')]))
  const events = []
  const seen = new Set()
  let pushed = 0

  // ---- 文件级 tick 回退 = 换局：newData 的计数器必须一起作废 ----
  //
  // ARMY_LAST_FILE_TICK 记的是「上一次读到的 tick」，而 newData 的唯一判据就是
  // `tick > ARMY_LAST_FILE_TICK`。新一局 tick 从 0 重新开始，而上一局已经读到过 200 ——
  // 于是 `0 > 200` 恒为假，newData 长期谎报 false，并且给出的理由是那句**具体但错误**的
  // 「同一个 tick=N 又读了一次」。指挥部下「这次是不是新数据」全靠 newData，所以这条谎报
  // 会把每一次新鲜的观测都标成陈旧的。
  //
  // 下面每个玩家的缓冲在 tick 回退时会被各自的 `prev` 分支重置，但那个分支需要先有一条
  // 采样；而计数器是**模块级**的，没人重置。所以在这里先做一次文件级判定：
  // 只要这一份的 tick 比上一份小，就把计数器置回 null（newData 落回 pushed > 0 的兜底）。
  //
  // ⚠️ 只在「两份都读到了 tick」时判定：tick 为 null（半截文件/老格式）时不猜。
  if (Number.isFinite(tick) && ARMY_LAST_FILE_TICK !== null && tick < ARMY_LAST_FILE_TICK) {
    events.push(
      `tick 回退（上一份 state.txt 是 ${ARMY_LAST_FILE_TICK}，这一份是 ${tick}）：` +
        `像是换了一局或读到了旧快照 —— 采样缓冲与 newData 计数器一起作废`,
    )
    ARMY_LAST_FILE_TICK = null
    // 缓冲也一起清：下面每个玩家的 tick 回退分支能重置它们，但那要求该玩家手上
    // 有一条 tick 可解析的旧采样。文件级回退时统一清掉更彻底，事件也只报这一条。
    for (const st of ARMY_TRACK.values()) st.samples = []
  }

  for (const key of Object.keys(armyByPlayer || {})) {
    const pid = Number(key)
    const a = armyByPlayer[key]
    seen.add(pid)
    let st = ARMY_TRACK.get(pid)
    if (!st) {
      st = { samples: [] }
      ARMY_TRACK.set(pid, st)
    }
    const prev = st.samples.length > 0 ? st.samples[st.samples.length - 1] : null

    // at= 变成垃圾（'?'、空、缺字段）：留着旧缓冲会把垃圾算成速度，直接作废。
    if (!a || !a.position) {
      if (st.samples.length > 0) {
        events.push(`p${pid}: army 行的 at= 不可解析（raw="${String(a?.raw ?? '').slice(0, 60)}"），缓冲已重置`)
      }
      st.samples = []
      continue
    }

    const x = a.position.x
    const z = a.position.z
    let reset = null
    if (prev) {
      const dtSec = (nowMs - prev.tMs) / 1000
      const moved = Math.hypot(x - prev.x, z - prev.z)
      if (Number.isFinite(tick) && Number.isFinite(prev.tick)) {
        if (tick < prev.tick) {
          reset = `tick 回退（${prev.tick} → ${tick}），像是换了一局或读到了旧快照`
        } else if (tick === prev.tick && moved > 1) {
          reset =
            `同一个 tick=${tick} 里坐标就变了 ${round1(moved)} 格（模组每拍只写一次，` +
            `这说明有另一个写者）`
        }
      }
      if (!reset && dtSec > 0 && moved > ARMY_JUMP_MIN_GRID && moved / dtSec > ARMY_JUMP_GPS) {
        reset =
          `坐标跳变 ${round1(moved)} 格 / ${round1(dtSec)} 秒 ≈ ${Math.round(moved / dtSec)} 格/秒` +
          `（上限 ${ARMY_JUMP_GPS} 格/秒）`
      }
      if (reset) {
        events.push(`p${pid}: ${reset} —— 缓冲已重置`)
        st.samples = []
      }
    }

    // 同一个 tick、同一片位置 = 这次读到的**不是新数据**。绝不推样本，否则速度会算成 0。
    const sameTick =
      prev !== null && Number.isFinite(tick) && Number.isFinite(prev.tick) && tick === prev.tick && !reset
    if (sameTick) continue

    st.samples.push({
      tick: Number.isFinite(tick) ? tick : null,
      tMs: nowMs,
      x,
      z,
      dist: Number.isFinite(a.distToOurTC) ? a.distToOurTC : null,
      count: Number.isFinite(a.count) ? a.count : null,
      mil: milOf.has(pid) ? milOf.get(pid) : null,
      bld: bldOf.has(pid) ? bldOf.get(pid) : null,
    })
    pushed++
    while (st.samples.length > ARMY_MAX_SAMPLES) st.samples.shift()
  }

  // 玩家消失（那一行不再出现）：缓冲作废，别让下次出现时接着算旧轨迹。
  for (const pid of [...ARMY_TRACK.keys()]) {
    if (seen.has(pid)) continue
    const st = ARMY_TRACK.get(pid)
    if (st && st.samples.length > 0) {
      events.push(`p${pid}: state.txt 里已经没有 army 行了（阵亡/消失），缓冲已重置`)
      st.samples = []
    }
  }

  const newData =
    Number.isFinite(tick) && ARMY_LAST_FILE_TICK !== null ? tick > ARMY_LAST_FILE_TICK : pushed > 0
  if (Number.isFinite(tick)) ARMY_LAST_FILE_TICK = tick

  const byPlayer = {}
  for (const pid of seen) {
    const st = ARMY_TRACK.get(pid)
    byPlayer[pid] = armyTrendOf(pid, st ? st.samples : [], nowMs)
  }

  return {
    tick: Number.isFinite(tick) ? tick : null,
    // false = 和上一次读到的是同一个 tick（这份不是新数据，速度**不会**被算成 0）
    newData,
    newDataNote: newData
      ? null
      : `同一个 tick=${tick} 又读了一次：模组每拍才重写一次 army 行，这份不是新数据。` +
        `速度沿用上一条采样，不会被算成 0 —— 下一次读之前先等一拍（约 5 秒）。`,
    sampledAtMs: nowMs,
    // 单位写清楚，别让调用方对着裸数字猜。
    units: {
      velocity: 'grid/sec（格/秒，世界坐标；x/z 是分量，speed 是模长）',
      etaToOurTC: 'sec（秒；按 distToOurTC 的收缩速度外推，正在远离时是 null）',
      approachSpeedGps: 'grid/sec（格/秒；distToOurTC 每秒缩短多少，> 0 = 正在接近）',
      sampleAgeSec: 'sec（秒；这条速度最新的数据点是多久之前观测到的）',
      windowSec: 'sec（秒；算速度用的是多长的时间窗）',
      milPerMin: 'units/min（军队人数每分钟变化）',
      bldPerMin: 'units/min（建筑数每分钟变化）',
    },
    // 这次读里发生的缓冲事件（重置原因、玩家消失）—— 排查「速度为什么是 null」全靠它。
    events,
    byPlayer,
  }
}

/**
 * 解析 state.txt。文件里的每个数值都由模组每隔几秒重写，所以这里读到的永远是最新，
 * 不做任何缓存。
 *
 * ⚠️ 唯一的例外是 `armyTrend`：它需要**连续多次**读取才能算出速度，所以本函数会把
 * 这一次的 `army pN` 采样写进模块级环形缓冲（见上面的注释）。除此之外没有副作用，
 * 也没有改动任何已有字段的含义 —— 新增的只有 `armyByPlayer` / `armyTrend` / `ourArmyInfo`。
 *
 * @param {string} text state.txt 正文
 * @param {object} [opts] 自测用：`{ now }` 覆盖墙钟（毫秒），免得测试里只能靠 sleep 造间隔。
 */
/**
 * 老模组没有 `modline=` 行时，只能靠版本号区间猜是哪条产线。
 *
 * 2026-12-04 起两条线的版本号分段：**多人版 1~999，单人版 1000 起**。
 * 这是约定，不是事实 —— 事实由模组自己写的 `modline=` 给出（见 parseState）。
 * 所以这里只是**兜底猜测**，调用方应当优先用 `modline`。
 */
const modverLike = (v) => {
  const n = Number(String(v ?? '').trim())
  if (!Number.isFinite(n)) return null
  return n >= 1000 ? 'solo' : 'mp'
}

export function parseState(text, opts = {}) {
  const nowMs = Number.isFinite(opts?.now) ? Number(opts.now) : Date.now()
  const out = { raw: {}, players: [] }
  let last = null
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    // `units p2 12:archer_2,34:spearman` —— 每玩家一行，编队注册表。
    //
    // 编队注册表（人工排查 / 日志对照用）：模组按 id 记编队，没有「全部军队」
    // 这种写法，所以这一行只能靠模组写出来。格式是 <id>:<短蓝图>，
    // 短蓝图由模组裁掉 unit_ 前缀和文明后缀（unit_ranger_wynguard_4_eng
    // -> ranger_wynguard），否则这一行会比 state.txt 里其它所有行加起来还长。
    const uLine = /^units p(\d+)\s+(.*)$/.exec(trimmed)
    if (uLine) {
      const pid = Number(uLine[1])
      const body = uLine[2].trim()
      out.unitsByPlayer = out.unitsByPlayer || {}
      out.unitsByPlayer[pid] =
        body === 'none' || body === '?'
          ? []
          : body
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => {
                const [id, bp] = s.split(':')
                return { id: Number(id), blueprint: bp || '?' }
              })
              .filter((u) => Number.isFinite(u.id))
      continue
    }
    if (/^units=/.test(trimmed) && last) {
      last.units = trimmed
        .slice(6)
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const m = /^(\S+)\s+x(\d+)\s+hp=(\S+)\s+spd=(\S+)/.exec(s)
          return m ? { blueprint: m[1], count: +m[2], hpEach: +m[3], speed: +m[4] } : { raw: s }
        })
      continue
    }
    // `comp=unit_a:12|unit_b:8 sampledAt=85 lag=4`
    //
    // 模组在最后追加了 sampledAt / lag 两个诊断字段。以前的解析是按 '|' 切开、
    // 每段用 lastIndexOf(':') 拆「蓝图:数量」，于是最后一段变成
    // `unit_b:8 sampledAt=85 lag=4` —— 蓝图名对得上，数量是 NaN。
    // 下游都用 Number(x)||0 兜住了所以没炸，但 composition 里会挂一个 NaN。
    // 先把尾巴剥掉再切，成本两行。
    if (/^comp=/.test(trimmed) && last) {
      last.composition = trimmed
        .slice(5)
        .replace(/\s+sampledAt=\S+/, '')
        .replace(/\s+lag=\S+/, '')
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const i = s.lastIndexOf(':')
          return i < 0 ? { blueprint: s } : { blueprint: s.slice(0, i), count: +s.slice(i + 1) }
        })
      continue
    }
    // `army p3 n=48 at=68,-25 distToOurTC=148` —— 每个敌方玩家的军队：数量 + 质心坐标 + 距我方 TC。
    //
    // 这是**唯一**的敌方位置来源（也是趋势 / 预判的唯一原料）。at= 是绝对世界坐标，
    // 和 state.txt 的 units / army 行是同一套绝对世界坐标（不是相对 TC 的偏移，
    // 那是意图文件里 ai_target_x/z 那一套）。
    //
    // ⚠️ 解析失败时必须留下 `position: null` 的记号，不能静默跳过 —— 上层要靠它重置采样
    // 缓冲，否则 at= 变成垃圾之后会把垃圾算成速度。
    const aLine = ARMY_LINE_RE.exec(trimmed)
    if (aLine) {
      const pid = Number(aLine[1])
      const body = aLine[2].trim()
      const atM = ARMY_AT_RE.exec(body)
      const nRaw = ARMY_N_RE.exec(body)
      const dM = ARMY_DIST_RE.exec(body)
      out.armyByPlayer = out.armyByPlayer || {}
      out.armyByPlayer[pid] = {
        player: pid,
        count: nRaw ? Number(nRaw[1]) : null,
        position: atM ? { x: Number(atM[1]), z: Number(atM[2]) } : null,
        distToOurTC: dM ? Number(dM[1]) : null,
        raw: body,
      }
      continue
    }
    // `ourArmy=12 distHome=13 distEnemy=222` —— 我方军队规模与两个距离。
    // 设伏时最有用的是 distHome：它说明我军还在家（十几格）还是已经压到敌人门口（两百多格）。
    const oaM = /^ourArmy=(\S+)\s+distHome=(-?\d+)\s+distEnemy=(-?\d+)/.exec(trimmed)
    if (oaM) {
      out.ourArmyInfo = {
        count: Number(oaM[1]) || 0,
        distHome: Number(oaM[2]),
        distEnemy: Number(oaM[3]),
      }
      // 老字段照旧留在 raw 里：这一行以前走的是「第一个 = 之前是键」的兜底分支，
      // 存成 raw.ourArmy = '12 distHome=13 distEnemy=222'。可能有调用方在读它，
      // 所以这里只是**多给一份结构化数据**，不改旧的。
      out.raw.ourArmy = trimmed.slice(trimmed.indexOf('=') + 1).trim()
      continue
    }
    // `   bldg barracks=2 house=3 archery_range=1` —— 某个玩家的**按类型**建筑明细。
    //
    // 为什么需要这一行：state.txt 的玩家行只有 `bld=19`（总数），回答不了
    // 「这个玩家到底有没有兵营」。而这是判断「零兵」根因的分水岭 ——
    //   有房子、没兵营      ⇒ 建造预算被别的类别挤出（要提高 production 权重）
    //   有兵营、木不够出兵  ⇒ 资源饿住（要改配比/等木）
    // 两种解释给出**相反**的处置，没有明细就只能猜。
    //
    // 模组侧同一份数据早就在扫了（AI_ScanBuildings 的 _local.buildings 带
    // owner/pid/bpName），但以前只 print 到 scarlog —— 而插件读的是 state.txt，
    // 所以 AI 从来没见过它。单人版把它写进 state.txt 后，这个分支就能接住。
    //
    // 多人版模组不写这行 ⇒ buildingDetail 恒为空 ⇒ 对多人版零影响。
    if (/^bldg /.test(trimmed) && last) {
      last.buildingDetail = {}
      for (const tok of trimmed.slice(5).split(/\s+/)) {
        const eqi = tok.indexOf('=')
        if (eqi <= 0) continue
        const nm = tok.slice(0, eqi).trim()
        const cnt = Number(tok.slice(eqi + 1))
        if (!nm || !Number.isFinite(cnt)) continue
        last.buildingDetail[nm] = cnt
      }
      continue
    }
    const m = PLAYER_RE.exec(trimmed)
    if (m) {
      last = {
        player: +m[1],
        relation: m[2],
        civ: m[3],
        age: m[4],
        food: +m[5],
        wood: +m[6],
        gold: +m[7],
        stone: +m[8],
        villagers: +m[9],
        military: +m[10],
        buildings: +m[11],
        armyHp: +m[12],
        composition: [],
        units: [],
        // 按类型的建筑明细；模组没写 `bldg` 行时保持 null（= 「没报告」，不是「没有建筑」）
        buildingDetail: null,
      }
      out.players.push(last)
      continue
    }
    const eq = trimmed.indexOf('=')
    if (eq > 0) out.raw[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  const strength = /^(-?[\d.]+)/.exec(out.raw.strength || '')
  out.strength = strength ? +strength[1] : null

  // ---- 战斗血量：从 armyHp 里剔掉经济单位 ----
  //
  // 实测量出的坑（2026-11-29，由队伍A指挥官发现）：引擎的 armyHp 把**工人象**这类
  // 经济单位也算进战斗力。p2 当时有 12 只工人象 × 500hp = 6000hp，全被算进 armyHp
  // 16630 里 —— 所有基于 armyHp 的比例都是虚高的（那个"3:1"实际只有 1.58:1）。
  //
  // 参谋拿 armyHp 算交换比就会算错，所以这里直接给出一个剔除后的数字。
  // 判据：蓝图名里带 worker / villager / trader / fishing 的一律视为非战斗单位。
  const NONCOMBAT_RE = /worker|villager|trader|fishing|monk|prelate|scholar|imam/i
  for (const pl of out.players) {
    let nonCombatHp = 0
    let nonCombatCount = 0
    // units[] 给出每种蓝图的 hpEach（count 恒为 1，这是 mod 输出的已知特性），
    // composition[] 给出真正的数量 —— 两者交叉才能算出该蓝图的合计血量。
    const hpByName = new Map()
    for (const u of pl.units || []) {
      if (u && u.blueprint && Number.isFinite(u.hpEach)) hpByName.set(u.blueprint, u.hpEach)
    }
    for (const c of pl.composition || []) {
      if (!c || !c.blueprint || !NONCOMBAT_RE.test(c.blueprint)) continue
      const hpEach = hpByName.get(c.blueprint)
      if (hpEach === undefined) continue
      nonCombatHp += hpEach * (Number(c.count) || 0)
      nonCombatCount += Number(c.count) || 0
    }
    pl.combatHp = Math.max(0, (pl.armyHp || 0) - nonCombatHp)
    pl.supportUnits = nonCombatCount
    pl.supportHp = nonCombatHp

    // ---- 用真实数值增强 comp（数据源 https://data.aoe4world.com/）----
    //
    // 给每个兵补上 hp / 造价 / 拆楼 DPS / 关键 classes，并汇总出这一家的
    // 【拆楼 DPS】。这个数字是「还要多少拍才能拆完」的唯一可靠输入。
    //
    // ⚠️ 为什么非要它：2026-12-03 的实测里，一支 36 人的军队有 19 个弓兵，
    //    而弓兵对建筑伤害是 0 —— 算下来拆楼 DPS 只有 61，45000 血的村庄要 147 拍。
    //    只看「36 打 7」，会得出「马上就赢了」的错误结论。
    //
    // 拆楼只有两条路：
    //   ① 火把：所有近战固定 10 dmg / 2.125s ≈ 4.7 DPS（贵的和便宜的一样快）
    //   ② siege 类武器：投石车 200/5.125 ≈ 39 DPS（200 费），Culverin 40/3.625 ≈ 11 DPS（875 费）
    // 弓兵两样都没有。
    const idxRoot = getUnitIndex()
    const idxUnits = idxRoot && idxRoot.units ? idxRoot.units : null
    if (idxUnits) {
      const torchPeriod = Number(idxRoot.__torchPeriod__) || 2.125
      let torchDps = 0
      let siegeDps = 0
      let torchUnits = 0
      let siegeUnits = 0
      let noTorchUnits = 0
      let totalCost = 0
      let knownHp = 0
      let unknownUnits = 0
      for (const c of pl.composition || []) {
        if (!c || !c.blueprint) continue
        const n = Number(c.count) || 0
        const e = idxUnits[c.blueprint]
        if (!e) {
          unknownUnits += n
          continue
        }
        c.hp = e.hp != null ? e.hp : null
        c.cost = e.c != null ? e.c : null
        c.classes = e.cl || null
        c.age = e.a != null ? e.a : null
        // 火把：近战才有
        const tdps = e.t ? e.t / torchPeriod : 0
        // siege 武器：投石车/攻城炮才有（sg = { d: 伤害, s: 攻速 }）
        const sdps = e.sg && e.sg.s ? e.sg.d / e.sg.s : 0
        c.torchDps = tdps ? +tdps.toFixed(2) : 0
        c.siegeDps = sdps ? +sdps.toFixed(2) : 0
        c.demolitionDps = +(tdps + sdps).toFixed(2)
        if (tdps > 0) { torchDps += tdps * n; torchUnits += n }
        if (sdps > 0) { siegeDps += sdps * n; siegeUnits += n }
        if (tdps === 0 && sdps === 0 && !NONCOMBAT_RE.test(c.blueprint)) noTorchUnits += n
        if (e.c) totalCost += e.c * n
        if (e.hp) knownHp += e.hp * n
      }
      const totalDps = torchDps + siegeDps
      pl.demolition = {
        dps: +totalDps.toFixed(1),           // 这一家对建筑的总伤害/秒
        torchDps: +torchDps.toFixed(1),
        siegeDps: +siegeDps.toFixed(1),
        torchUnits,                          // 有火把的兵（近战）
        siegeUnits,                          // 有 siege 武器的兵
        noTorchUnits,                        // ★ 一个建筑都拆不了的兵（弓兵为主）
        perTick: +(totalDps * 5).toFixed(0), // 1 拍 = 5 秒
        unitCost: totalCost,
        knownHp,                             // 和 mod 的 armyHp 对账用（实测分毫不差）
        unknownUnits,                        // 索引里没有的蓝图数：有它就说明上面的和是不全的
        source: UNIT_DATA_URL,
      }
    }
  }

  out.alerts = out.raw.alerts && out.raw.alerts !== 'none' ? out.raw.alerts.split(',') : []
  out.matchOver = out.raw.matchOver || 'unknown'
  out.tick = out.raw.tick ? +out.raw.tick : null
  out.intent = out.raw.intent || ''
  // ---- 这一份 state.txt 到底读全了没有 ----
  //
  // 模组**整篇重写** state.txt（AI_WriteStateFile 是一次性覆盖写，没有临时文件 + 原子替换），
  // 所以「另一台机器/另一个函数正在重写时读到它」是常态而不是异常 —— 本文件末尾的
  // autoCurate 轮询里就明写着「state.txt 不存在 / 正在被重写：下一轮再看」。
  //
  // 半截文件的危害不是「读不到」，而是**缺失的行会被当成观测**：
  //   · 没有 aip= 行 → aiBound 历史上曾为 true（见下面的长注释）
  //   · 没有 sync= 行 → multiplayer=false → 多人局被误判成单机
  // 于是「这份文件没说」和「这份文件说没有」变成了同一件事。
  //
  // 判据取三条**几乎总在文件里、而且分处头/中/尾**的行：tick（第一行）、modver（头部）、
  // sync（末尾）。三条全有才认这一份是完整的；缺任何一条就 complete=false，
  // 所有**决策型**消费者（canCommand / feiyu_mission 的硬性前置）一律不动。
  // 只读展示（feiyu_status 的字段、战报归档）不受影响 —— 它们照旧把值给出来。
  out.completeMissing = ['tick', 'modver', 'sync'].filter(
    (k) => !Object.prototype.hasOwnProperty.call(out.raw, k),
  )
  out.complete = out.completeMissing.length === 0

  // ---- 这条产线是哪一边：solo 还是 mp（模组自己在 12-04 之后会写 modline=）----
  //
  // 和这三个概念严格区分：
  //   modline = 这份代码**按哪个 profile 编译的**（编译期常量 AI_PROFILE）
  //   sync=   = 这一局**单机还是多人**（运行时）
  //   aip=    = 这个 AI **是不是本机托管**
  //
  // 三者互不代替。老模组不写 modline → null（不是 "mp"，也不是 "solo"）。
  // 版本号从 2026-12-04 起分段了（多人版 1~999、单人版 1000 起），但那是约定；
  // 这一行是**事实**。两者对不上时以这一行为准。
  const modlineRaw = String((out.raw && out.raw.modline) || '').trim().toLowerCase()
  out.modline = modlineRaw === '' ? null : modlineRaw
  // 版本号区间推算**永远算**，不是只在 modline 缺失时算 —— 否则下面的一致性检查
  // 就是个永远不触发的死分支（第一版就是这样写错的，实测才看出来）。
  out.modlineGuess = modverLike(out.raw && out.raw.modver)
  if (out.modline !== null && out.modlineGuess !== null && out.modline !== out.modlineGuess) {
    out.modlineMismatch =
      `modline=${out.modline} 与版本号区间推出的 ${out.modlineGuess} 对不上 —— ` +
      `以 modline 为准（它是构建自己写的，版本区间只是约定）。`
  }
  // ---- 本机能不能真正指挥这个 AI ----
  //
  // 模组报 `aip=ok` / `aip=NOT-LOCAL` / `aip=unknown` / `aip=n/a`。
  //
  // ⚠️ 关键：`NOT-LOCAL` **不等于**「指挥不了」。
  //
  // 引擎是主机制（AIPlayer_GetLocalFromPlayer 只在本机模拟该玩家时给句柄），所以
  // 非本机的 AI 本机应用不了 —— 但模组有「广播-anyway」：当本机是广播权威、且这是
  // 多人局时，它会把意图 `AI_BroadcastIntent` 出去，由**模拟这个 AI 的那台机器**应用。
  // （2026-11-30 实测：A机 指挥本地 p4、B机 收到广播指挥 p3，两台锁步。）
  //
  // 所以能不能指挥取决于两件事，缺一不可：
  //   ① 多人局（有对端可以接广播）—— 看模组写的 `sync=` 行
  //   ② aip 不是 n/a（大厅里确实设了接管，有 AI 可指挥）
  //
  // 早期版本只看 ①，于是在多人局里对非本机 AI 直接拒绝开局 —— 而那正是支线刚刚
  // 跑通的场景。这是典型的「观测层撒谎」：aip= 是观测，广播是功能。
  //
  // ⚠️ `aipRaw === ''`（**文件里根本没有 aip= 这一行**）必须是独立的一类，不能靠字面值判。
  //
  // 模组是**整篇重写** state.txt 的（没有原子替换），所以「正在被重写的那一刻读到它」
  // 是真实且会重复发生的状态（本文件末尾 autoCurate 的 catch 里就写着这句）。
  // 而 `!''.startsWith('n/a')` 与 `'' !== 'unknown'` **同时为真** —— 半截文件里的
  // 缺失行会被读成「AI 已绑定」：多人权威机上 canCommand 跟着变真，feiyu_mission 的
  // 硬性前置被放行，然后整局在指挥一个不存在的绑定，且没有任何报错。
  // 所以「没有这一行」显式归成「没绑定」，上面算出的 complete 与本字段一起收口。
  // ★★★ 2026-12-03 真机联机实测：锚点是谁，和「能不能指挥某个玩家」是两回事。
  //
  // 那一局：大厅设的接管槽是 p4，模组锚点却是 p3。
  //   MI skip p4 (no AIPlayer handle)      ×11 次   ← p4 从来没被应用过
  //   MI APPLIED p3 ...                    多次      ← p3 一直在生效
  // 而 canCommand 答的是「本机能指挥它自己的锚点吗」= 是，
  // 于是 feiyu_mission players:[4] 返回了 ok:true + seeded，而 p4 一个字都没到达。
  //
  // 所以把锚点解出来，让 mission 能对比「你要指挥的」和「本机真能指挥的」。
  out.anchorPlayer = (() => {
    const m = /driving p(\d+)/.exec(String(out.raw.intent || ''))
    return m ? Number(m[1]) : null
  })()

  const aipRaw = (out.raw.aip || '').trim()
  out.aipLineMissing = aipRaw === ''
  out.aiHostedLocally = aipRaw.startsWith('ok') ? true : aipRaw.startsWith('NOT-LOCAL') ? false : null
  out.aiBound = aipRaw !== '' && !aipRaw.startsWith('n/a') && aipRaw !== 'unknown'

  // 解析 sync= 行：
  //   sync=multiplayer role=authority net=ok
  //   sync=multiplayer role=client net=waiting-for-loopback
  //   sync=single-player (intent applied locally)
  const syncRaw = out.raw.sync || ''
  out.multiplayer = syncRaw.startsWith('multiplayer')
  out.syncRole = (() => {
    const m = /role=(\w+)/.exec(syncRaw)
    return m ? m[1] : null
  })()
  out.netState = (() => {
    const m = /net=(\S+)/.exec(syncRaw)
    return m ? m[1] : null
  })()
  // ---- 两端 mod 版本（模组写的 netver=，见 AI_NetVerText）----
  //
  //   netver=22                      两端一致（已由**对端**证明：意图载荷或 9002 回声）
  //   netver=22/19 MISMATCH          ★ 对端不同：载荷会按本机布局解码，这局必掉同步
  //   netver=22/unknown(old-peer)    对端是旧构建：不写第 14 段、也听不懂 9002，永远不会答
  //   netver=22/unknown(no-echo)     对端可能是新构建，回声只是还没到
  //
  // 四种状态**不能折成两种**：把 unknown 当 mismatch 是谎报警，把 unknown 当一致是
  // 给出一个它从未验证过的结论 —— 那正是这个字段要消灭的「查不清」。
  //
  // ⚠️ old-peer 和 no-echo 也必须分开：一个是「永远不会来」，一个是「还没到时候」。
  // 混成一个，人就会在开局前几秒把「正常等待」读成「版本不一致」。模组的 9002 回声
  // 就是为此存在的 —— 有了它，**权威机**（一直是 DSH 这台）也能拿到对端版本，
  // 不再只会在自己的回环里空转。
  //
  // 单机局模组根本不写这一行（AI_NetVerText 返回 nil），所以这里得到 null，而不是
  // 一个假的「一致」。
  //
  // ⚠️ 不要把它加进上面的 completeMissing：单机本来就没有这一行，加进去等于把每一份
  // 单机 state.txt 都判成「没读全」。它在文件里紧跟在 sync= 之后，半截文件可能读到了
  // sync= 却没有 netver= 一行 —— 那种情况只会掉回 null（= 不知道），不会误报。
  out.netVersion = (() => {
    const raw = (out.raw.netver || '').trim()
    if (raw === '') return null
    const mismatch = /\s+MISMATCH$/.test(raw)
    const body = raw.replace(/\s+MISMATCH$/, '').trim()
    const slash = body.indexOf('/')
    const oursNum = Number(slash < 0 ? body : body.slice(0, slash))
    // 没有 '/' 就是「两端一致」的形状：模组只在一致时写 netver=<我们自己的版本>，
    // 所以这时 peer 就等于 ours。有 '/' 时右半边要么是数字（对端版本），要么是
    // unknown(原因) —— 后者 peer 记为 null（不知道），而不是 0 或 NaN。
    const peerText = slash < 0 ? body : body.slice(slash + 1)
    const peer = /^\d+$/.test(peerText) ? Number(peerText) : null
    // 括号里的原因单独给一份：old-peer / no-echo 的区别就是「永远不会来」和
    // 「还没到时候」，调用方不该被迫去正则拆 peerText。
    const whyM = /^unknown\((.*)\)$/.exec(peerText)
    return {
      ours: Number.isFinite(oursNum) ? oursNum : null,
      peer, // null = 对端未知（旧版 / 回声还没到 / 无法归属）
      peerText, // 原样留着：unknown(old-peer) 那个括号就是诊断线索
      why: whyM ? whyM[1] : null, // 'old-peer' | 'no-echo' | null
      mismatch, // 只有模组明确写了 MISMATCH 才为真
      state: mismatch ? 'mismatch' : peer === null ? 'unknown' : 'match',
      raw,
    }
  })()

  // 真正能不能指挥
  //
  // complete 是最外层的一道闸：读到半截文件时 aip= / sync= 都可能**还没写出来**，
  // 这时候从它们身上推出来的任何结论都不可信。所以「没读全」直接等于「不能指挥」
  // （结论是「过一拍重读」，不是「这局完了」）。
  // ★★★ 2026-12-03: THE `multiplayer && authority` BRANCH IS GONE, AND IT MUST
  // STAY GONE.
  //
  // It used to read:
  //     (out.aiHostedLocally === true || (out.multiplayer && out.syncRole === 'authority'))
  //
  // The second half said 'I am the broadcast authority, so I can drive an AI that
  // another machine simulates -- I will broadcast the intent and the peer applies
  // it'. That was the 2026-11-30 design. It does not work: GE_BroadcastMessage is
  // never dispatched to mods (six-event control test, v31: BuildItemStart=1,
  // DamageReceived=5, BroadcastMessage=0), so netAppliedEver has been 0 in every
  // match since.
  //
  // The retraction landed 40 lines below this one (see the aiHostWarning branch
  // that says '跨机广播对模组不派发 -- 从这个会话指挥不到它'), and nobody removed
  // THIS line. So the two halves of the same file disagreed, and canCommand won:
  // it is the only hard gate feiyu_mission has.
  //
  // Cost, measured 2026-12-03: a stress-test commander was dispatched to command
  // an AI hosted on the other PC. It wrote strategy_p3.txt four times, reasoned
  // carefully about p3's economy, and not one byte ever reached the AI -- while
  // mission had answered ok:true and the playbook told it 'p3 is yours'.
  //
  // A green light that costs a whole agent-run is worse than a false red: a false
  // red costs one retry, a false green costs the entire session and teaches the
  // caller something false.
  //
  // So: local hosting is the ONLY way to command an AI. If a future version finds
  // a channel that really delivers, do not restore this OR-expression -- make the
  // mod report 'the peer confirmed it applied intent N' and require THAT evidence.
  out.canCommand = out.complete && out.aiBound && out.aiHostedLocally === true

  out.aiHostWarning = (() => {
    if (!out.complete) {
      return (
        `这一份 state.txt 没读全（缺 ${out.completeMissing.join(' / ')} 行）—— 模组正在整篇重写它。` +
        `这不是「不能指挥」，是「这次读到的是半截」：等一拍（约 5 秒）再读一次即可。` +
        `（半截文件里的「缺失」会被读成「没有」，所以这一轮的任何结论都不要当真。）`
      )
    }
    if (!out.canCommand) {
      if (!out.aiBound) {
        if (out.aipLineMissing) {
          return (
            'state.txt 里没有 aip= 这一行。它不该在完整的一份里缺失 —— ' +
            '要么读到了半截（下一拍再读），要么模组版本太旧（state.txt 的 modver= 会告诉你）。' +
            '这一轮**不当成「已绑定」**：没有挂载证据就不下命令。'
          )
        }
        return '大厅里没有把任何 AI 栏位设为「接管」，没有可指挥的对象。'
      }
      if (out.aiHostedLocally === false && !out.multiplayer) {
        return (
          '这个 AI 不在本机托管，而且这是单机局 —— 没有任何对端能接广播，' +
          '写入的意图不会生效。'
        )
      }
      if (out.aiHostedLocally === false && out.multiplayer) {
        // ★ 2026-12-03: 这里以前写「让跑 DSH 的那台机器当房主，使它成为广播权威」，
        // 那个建议是错的 —— 当上权威也发不出去。见下面第二段。
        return (
          '这个 AI 由别的机器模拟，而本机拿不到它的 AIPlayer 对象' +
          '（AIPlayer_GetLocal / GetLocalFromPlayer 都只对本机托管的 AI 返回对象）。' +
          '跨机广播这条路不通：Command_PlayerBroadcastMessage 调用会返回成功，' +
          '但 GE_BroadcastMessage 事件从不对模组派发（六事件对照实测，只有它恒为 0）。' +
          '所以从这个会话指挥不到它 —— 只能在【托管它的那台机器】上跑 DSH，' +
          '或者改大厅配置让这个 AI 落到本机。\n' +
          '【已测的托管事实（2026-12-03，三局真机对照）】\n' +
          '  · 引擎把每个 AI 分给某一台机器模拟；只有那台机器能拿到句柄。\n' +
          '  · ⚠️ 不是「谁建房」决定的 —— 实测有一局是主人建的对局，AI 仍然分给了别人。\n' +
          '  · role=authority/client 是广播权威（挑编号最小的人类），与托管无关。\n' +
          '  · 日志判据：`[AI] AII: bound to slot N` = 本机拿到了；\n' +
          '              `allied AI(s) N exist but none is local to this machine` = 本机没拿到。\n' +
          '  ⇒ 目前没有可靠办法指定托管机器；换局重开是唯一的实用手段。'
        )
      }
      return '本机无法指挥这个 AI（详见 aip= 与 sync= 两行）。'
    }
    if (out.aiHostedLocally === false && out.multiplayer) {
      // ★★ 2026-12-03 撤回一条假声明。
      // 这里原来写着「意图会通过引擎广播发给那台机器，这条路径可用（已实测）」。
      // 实测（v31，六事件对照）证明广播对模组完全不派发：
      //   GE_BuildItemStart=1  GE_DamageReceived=5      <- 都真触发了
      //   GE_BroadcastMessage=0                          <- 只有它恒为 0
      // 所以「可用」是假的。照这句话去指挥一个对端托管的 AI，会得到 ok:true，
      // 而游戏里什么都不会发生 —— 正是这个项目反复踩的假绿灯。
      return (
        '这个 AI 由别的机器模拟，本机拿不到它的 AIPlayer 对象，' +
        '而跨机广播对模组不派发 —— 从这个会话指挥不到它。' +
        '要指挥它，得在托管它的那台机器上跑 DSH。'
      )
    }
    return null
  })()
  out.simtick = out.raw.simtick ? +out.raw.simtick : null
  out.pose = (out.raw.pose || '').split(/\s{2,}/)[0]
  out.gather = (out.raw.gather || '').split(/\s{2,}/)[0]
  out.ours = out.players.find((p) => p.relation === 'ours') || null
  out.enemy = out.players.find((p) => p.relation === 'enemy') || null

  // ---- 我方拆楼能力（数据源 https://data.aoe4world.com/）----
  //
  // 「还要多少拍才能拆完」这个问题，以前只能靠肉眼看建筑在不在掉。
  // 现在能直接算：demolition.perTick × 剩余拍数 ≥ 敌方建筑总血量。
  //
  //   enemyBuildingsHp  = Σ(敌方各玩家 bld 数) × 按类型估的血量
  //   ticksToFinish     = enemyBuildingsHp ÷ perTick
  //
  // ⚠️ 建筑血量按【平均值 1000】估 —— 真值随类型差 5 倍
  //    （house 750 / farm 300 / barracks 1500 / TC 2500 / 首都 TC 7000）。
  //    所以这个数只用来判断【数量级】：<30 拍 = 快了，>100 拍 = 别等。
  //    要精确的话，用 knowledge/units-mp.json 里的 buildings 表逐栋算。
  const AVG_BUILDING_HP = 1000
  const oursD = out.ours && out.ours.demolition ? out.ours.demolition : null
  if (oursD && oursD.perTick > 0) {
    let enemyBld = 0
    for (const p of out.players) {
      if (p.relation === 'ours' || p.relation === 'ally') continue
      enemyBld += Number(p.buildings) || 0
    }
    out.demolitionOutlook = {
      ourPerTickDamage: oursD.perTick,
      enemyBuildings: enemyBld,
      enemyBuildingsHpEstimate: enemyBld * AVG_BUILDING_HP,
      ticksToFinish: enemyBld > 0
        ? Math.ceil((enemyBld * AVG_BUILDING_HP) / oursD.perTick)
        : 0,
      hpEstimateNote: `敌方建筑血量按均 ${AVG_BUILDING_HP} 估（真值 house 750 / barracks 1500 / TC 2500 / 首都 7000）`,
      // 这 21 个兵一个建筑都拆不了 —— 弓兵占多数时的典型形态
      deadWeight: oursD.noTorchUnits,
      source: UNIT_DATA_URL,
    }
  }

  // ---- 是不是弑君局 ----
  //
  // 模组对每个有国王的玩家输出一行 `king=unit_king_1_eng alive=yes ...`。这一行的
  // 存在本身就说明弑君模式开着（国王单位只在弑君局里出现）。
  //
  // 为什么必须派生这个：战法库里最重要的两条弑君战法（"国王 200 血是唯一关键"、
  // "用 ai_target_kind=enemy_king 斩首"）标签都是 situation: regicide，而原来的
  // 情境推导只从 alerts + 兵数/资源推，**永远推不出 regicide** —— 于是这两条
  // 结构上不可选，45 分钟僵局时参谋压根看不到斩首这个选项。
  out.regicide = /(^|\n)\s*king=\S+/m.test(text) && /(^|\n)\s*king=\S+.*alive=yes/m.test(text)

  // ---- civ= 与 map= 是两个字段 ----
  //
  // 历史坑：模组那行叫 `map=`，但值来自 Player_GetRaceName() —— **是文明，不是地图**。
  // 实测 2026-11-30：5 份 state.txt 全部写着 `map=english`，而那些局的真实地图是
  // 自制场景（bob ross-navy / sc2-8人无限矿小 之类），名字根本不在文件里。
  // 字段名撒谎和值不对一样糟，所以模组现在拆成两行：
  //   civ=<文明>   ← 原来 map= 里的东西
  //   map=<真地图名 或 ?>
  // 这里同时兼容旧文件：没有 civ= 时退回 raw.map。
  const civRaw = (/(^|\n)civ=(.*)/.exec(text) || [])[2]
  const mapRaw = (/(^|\n)map=(.*)/.exec(text) || [])[2]
  out.civ = (civRaw !== undefined ? civRaw : mapRaw || '').trim()
  out.map = (mapRaw || '').trim()
  // 敌方国王是否看得见（模组新增的 enemyKing= 行）。这条让"斩首"类战法在真正
  // 打得着的时候优先被选中，而不是在看不见的时候瞎冲。
  const ekRaw = (/(^|\n)enemyKing=(.*)/.exec(text) || [])[2] || ''
  out.enemyKingVisible = ekRaw.trim() !== '' && !ekRaw.startsWith('not-visible')
  out.enemyKingDist = (() => {
    const m = /distToOurTC=(-?\d+(?:\.\d+)?)/.exec(ekRaw)
    return m ? Number(m[1]) : null
  })()

  // ---- 模组的自检结果 ----
  //
  // 模组每拍比对「我以为的状态」和「事实」，矛盾就写 selfcheck=CONFLICT <code>,...
  // 这一行是为了对付本项目最贵的一类 bug：**事实记下来了，但对外字段来自另一条
  // 更陈旧的推导路径**。2026-11-30 一天之内撞了 10 次同类（matchOver 卡 unknown、
  // alerts 漏报、commandSlots 恒空……）。
  //
  // 消费方看到 CONFLICT 时必须**不相信周围的字段**，回 scarlog 查原始事实。
  const scRaw = (/(^|\n)selfcheck=(.*)/.exec(text) || [])[2] || ''
  out.selfcheckOk = scRaw.trim() === 'ok'
  out.selfcheckConflicts = scRaw.startsWith('CONFLICT')
    ? scRaw
        .replace(/^CONFLICT\s*/, '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : []

  // ---- 本局到底归谁指挥 ----
  //
  // 大厅里设成「接管」的栏位数（state.txt 的 slots= 行）决定规模。两个栏位都设为接管时，
  // 两边 AI 都由本机指挥 —— 这就是「自己打自己」模式，此时 enemy 那一边其实是你的另一只手。
  //
  // 一个冷启动的 AI 看 players 列表会把 enemy 当成对手直接忽略（实测踩过），
  // 所以这里必须把「归你指挥的引擎编号」直接算好给它，而不是让它自己猜。
  //
  // 判据：接管栏位数 ≥ 对局里的 AI 数 → 所有 AI 都归你；否则只算我方那个。
  out.commandSlots = (out.raw.slots || '')
    .split(',')
    .map((s) => Number(s.trim()))
    // slots= 为空时，''.split(',') 会得到 ['']，Number('') 是 0 —— 那会变成一个
    // 假的槽位，把 commandSlots.length 从 0 变成 1，进而把镜像判定弄错。必须滤掉非正数。
    .filter((n) => Number.isFinite(n) && n > 0)
  out.aiPlayers = out.players.filter((p) => !String(p.relation || '').endsWith('-human')).map((p) => p.player)
  out.isMirrorMatch = out.commandSlots.length > 1 && out.commandSlots.length >= out.aiPlayers.length
  out.commandPlayers =
    out.isMirrorMatch && out.aiPlayers.length > 0
      ? out.aiPlayers
      : out.ours
        ? [out.ours.player]
        : []

  // ---- 敌方态势趋势（预判用）----
  //
  // 这一段**只新增字段**，上面任何已有字段的含义都没动：
  //   armyByPlayer  这一次读到的 army 行（数量 + 质心 + 距我方 TC），原样给出来当证据
  //   armyTrend     连续采样推出来的速度 / 到达时间 / 产能趋势（见 sampleArmyTrend）
  // 没有 army 行的老版本 state.txt 里，armyByPlayer 是 {}，armyTrend.byPlayer 也是 {} ——
  // 不是 null，调用方不用为「文件格式老」写另一条分支。
  out.armyByPlayer = out.armyByPlayer || {}
  out.armyTrend = sampleArmyTrend(out.armyByPlayer, out.players, out.tick, nowMs)

  // ---- 起手资源（供 deriveSituations 判档）----
  //
  // 只在【本局第一次】读到我们的资源时记一次，之后不再更新 —— 要的是起手值。
  // 换局判定用 tick 回退（和 ARMY_TRACK 同一口径）。
  // 读不到 ours 时不记：半截 state.txt 不该被当成起手。
  do {
    const ourP =
      (Number.isFinite(opts?.playerIndex)
        ? out.players.find((x) => x.player === opts.playerIndex)
        : null) ||
      out.ours ||
      null
    if (!ourP) break
    const t = Number(out.tick)
    if (START_RES.food !== null && Number.isFinite(t)) {
      const prev = Number(START_RES.key)
      if (Number.isFinite(prev) && t < prev) {
        START_RES.key = null
        START_RES.food = null
        START_RES.wood = null
        START_RES.gold = null
        START_RES.stone = null
      }
    }
    if (START_RES.food === null && Number.isFinite(Number(ourP.food))) {
      START_RES.key = Number.isFinite(t) ? t : null
      START_RES.food = Number(ourP.food)
      START_RES.wood = Number(ourP.wood || 0)
      START_RES.gold = Number(ourP.gold || 0)
      START_RES.stone = Number(ourP.stone || 0)
    }
  } while (false)

  // startResources 永远是对象（哪怕还没记到），调用方不用写另一条分支。
  out.startResources = {
    food: START_RES.food,
    wood: START_RES.wood,
    gold: START_RES.gold,
    stone: START_RES.stone,
  }

  return out
}

// ------------------------------------------------------------------ 情境推导
/**
 * 从战况里推导「情境」标签（战法库 situation 词汇表里能真正参与打分的那几个）。
 *
 * 模组只会产出 3 个警报名（enemy_army_near / wood_low / no_army），而战法库的
 * situation 词汇表远大于此 —— 不派生的话这个打分维度对绝大多数条目恒为 0 分，
 * 排名退化成"按文件顺序取前 N 条"，新加的战法永远进不了提示词。
 * 开局注入与 feiyu_doctrine 都用这一套口径，避免"开局选的和中途查的不一致"。
 *
 * @param {object} st parseState 的返回值
 * @param {number} [playerIndex] 受控 AI 的引擎编号；省略时用 st.ours。
 *   一个 st 里可能有多个「我方」（自己打自己），**受控的那个**才是本局视角，
 *   所以 feiyu_mission 会把它传进来；不传时退化成 st.ours，行为与旧版一致。
 * @returns {string[]}
 */
export function deriveSituations(st, playerIndex) {
  const state = st || {}
  const derived = Array.isArray(state.alerts) ? state.alerts.slice() : []
  const players = Array.isArray(state.players) ? state.players : []
  const ours =
    (Number.isFinite(playerIndex) ? players.find((x) => x.player === playerIndex) : null) ||
    state.ours ||
    null
  if (ours) {
    const mil = Number(ours.mil ?? ours.military ?? 0)
    const vill = Number(ours.vill ?? ours.villagers ?? 0)
    const age = Number(ours.age || 0)
    const bld = Number(ours.bld ?? ours.buildings ?? 0)
    if (mil === 0) derived.push('mil_zero')
    if (mil === 0 && age >= 2) derived.push('no_army_despite_ranged')
    if (vill > 0 && bld > 0 && Number(ours.food || 0) > 800) derived.push('resource_hoarding')
    if (Number(ours.wood || 0) < 120) derived.push('wood_short')
    if (age >= 2) derived.push('age_up_done')
    if (vill >= 20 && bld >= 10) derived.push('army_building')
  }
  // 起手资源档位。
  //
  // 为什么需要这条派生：str_075（「起始资源 5 万时别造村民」）原来挂的是
  // resource_hoarding，而那个标签是「此刻食物 > 800」—— 标准局食物一过 800
  // 就把一条 5 万专用战法顶到第一名（实测 10.25/10.5，见
  // feiyu-reports/exp-attackmove-20261201/doctrine.json）。
  //
  // 现在 str_075 改挂下面这个标签，只有起手真的到量级时才命中。
  //
  // ⚠️ situation 匹配是【双向子串】（见 selectDoctrine），所以这个名字必须
  // 与任何已有标签互不包含 —— start_res_high 和 resource_hoarding 互不包含，
  // 安全；但命名成 resource_hoarding_high_start 就会被 resource_hoarding 命中。
  //
  // startResources 缺失（老版本 state / 还没读到）时不派生 —— 宁可少给一条
  // 战法，也不要把「不知道」当成「标准起手」。
  {
    const sr = state.startResources
    if (sr && Number.isFinite(Number(sr.food)) && Number(sr.food) >= HIGH_START_FOOD) {
      derived.push('start_res_high')
    }
  }
  // 弑君局必须派生：库里 situation=regicide 的条目否则永远拿不到那 +4 分
  // （实测 str_028 / str_058 曾排在 58 条里的第 47 位，注入位根本轮不到）。
  if (state.regicide) derived.push('regicide')
  // 敌方国王看得见时才推 enemy_king_visible：斩首战法应在真正打得着的时候优先，
  // 而不是在看不见的时候鼓励参谋瞎冲。
  if (state.enemyKingVisible) derived.push('enemy_king_visible')
  return derived
}

// ------------------------------------------------------------------ 战法库
/**
 * 读战法库，并把「库是空的」和「库读坏了」**分开报告**。
 *
 * 接受两种形状：
 *   { "lessons": [ { "lesson": "..." }, ... ] }
 *   [ "战法一", { "lesson": "战法二" }, ... ]
 *
 * 返回 { lessons, error }：
 *   error === null 且 lessons 为空 → 文件不存在（ENOENT）：这个人还没攒过战法，正常
 *   error !== null                → 文件在，但读/解析坏了：调用方必须把它说出来
 *
 * ★ 2026-12-03: 以前 catch 一律 `return []`，于是「文档里多了一个尾逗号」和「从没攒过
 * 战法」在下游是同一个结论 —— 指挥官被告知「按常识打」，而真相是库被改坏了、该去修。
 * 代价是调用方要多看一个字段，换来「坏掉」不再被静默。
 */
export async function readDoctrineLib(file) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (e) {
    // ENOENT = 还没攒过战法。空库是正常状态，不是故障。
    if (e && e.code === 'ENOENT') return { lessons: [], error: null }
    // 其余（权限 / 被占用 / 磁盘）都是真故障，必须与「为空」分开报。
    return { lessons: [], error: `战法库读取失败：${String(e?.message ?? e)}` }
  }
  try {
    // 容得下 UTF-8 BOM：玩家用记事本 / PowerShell 的 Set-Content -Encoding UTF8
    // 保存过战法库，文件头就会多一个 \uFEFF，JSON.parse 直接抛，整库读成空。
    // 这类"我明明写了十条却一条都不生效"的故障极难自查，所以在这里兜住。
    let j
    try {
      j = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch (e) {
      return { lessons: [], error: `战法库读取失败：JSON 解析失败（${String(e?.message ?? e)}）` }
    }
    const arr = Array.isArray(j) ? j : Array.isArray(j?.lessons) ? j.lessons : null
    // 解析得动却没有战法数组（例如被改成 {"lessons": null}）同样是坏掉 ——
    // 当成空库，又和「没写过」混成一个结论了。
    if (arr === null) {
      return {
        lessons: [],
        error: '战法库读取失败：形状不对 —— JSON 能解析，但既不是战法数组、也没有 lessons 数组',
      }
    }
    const lessons = arr
      .map((it, i) => {
        if (typeof it === 'string') {
          return { lesson: it.replace(/\s+/g, ' ').trim(), tags: {}, id: '#' + i, confidence: 'medium', seq: i }
        }
        const text = it?.lesson ?? it?.text ?? it?.summary ?? ''
        const idStr = String(it?.id ?? '#' + i)
        const m = /(\d+)/.exec(idStr)
        return {
          lesson: String(text).replace(/\s+/g, ' ').trim(),
          tags: it?.tags && typeof it.tags === 'object' ? it.tags : {},
          id: idStr,
          claim: it?.claim ? String(it.claim) : '',
          confidence: it?.confidence ? String(it.confidence) : 'medium',
          // 这四个月后要用的字段必须**显式搬运** —— 这个 mapper 只挑它认识的键，
          // 漏一个就等于那个字段在整条下游链路里不存在。
          // 实测 2026-11-30：加了退场标记和命中计数，但没在这里搬，于是
          // selectDoctrine 的 retired 过滤永远为假、feiyu_prune 也算不出命中数。
          retired: it?.retired === true,
          hits: Number(it?.hits) || 0,
          lastHitMatch: it?.lastHitMatch ? String(it.lastHitMatch) : null,
          retiredReason: it?.retiredReason ? String(it.retiredReason) : '',
          // 库里按 id 递增追加，数字越大越新
          seq: m ? Number(m[1]) : i,
        }
      })
      .filter((x) => x.lesson)
    return { lessons, error: null }
  } catch (e) {
    // 这里只剩「条目形状怪到 map 都要抛」的情况；不能悄悄当成空库。
    return { lessons: [], error: `战法库读取失败：${String(e?.message ?? e)}` }
  }
}

/** 只要条目（旧接口）：读失败与空库都给空数组，要区分两者的调用方用 readDoctrineLib。 */
export async function loadDoctrineLib(file) {
  const { lessons } = await readDoctrineLib(file)
  return lessons
}

/**
 * 从战法库里**检索**本局最相关的若干条。
 *
 * 设计口径（见 feiyu-commander 技能）：每局取 5~8 条注入，不是整库灌进去 ——
 * 灌进去既撑爆上下文，又会把参谋的注意力摊薄到无关条目上。
 *
 * 打分依据 tags（civ / phase / situation / role）与本局实况的匹配度；
 * 同分时新的优先。返回条目里带 score，方便排查"为什么这条被选中"。
 *
 * @param {Array} lessons loadDoctrineLib 的返回值
 * @param {object} ctx { civ, phase, situation: string[], role: string[] }
 * @returns {Array} 按分数降序
 */
export function selectDoctrine(lessons, ctx = {}) {
  const civ = String(ctx.civ || '').toLowerCase()
  const phase = String(ctx.phase || '').toLowerCase()
  const roles = (Array.isArray(ctx.role) ? ctx.role : ctx.role ? [ctx.role] : []).map((r) =>
    String(r).toLowerCase(),
  )
  const situations = (Array.isArray(ctx.situation) ? ctx.situation : ctx.situation ? [ctx.situation] : []).map(
    (s) => String(s).toLowerCase(),
  )
  return (lessons || [])
    // 退场标记：retired=true 的条目不参与排序，因此不会被注入、也不会被
    // feiyu_doctrine 检索到。用「标记」而不是「删除」是有意的 ——
    // 哪条该退休是判断问题，不是能自动决定的事（eng_180），所以这个动作必须可逆。
    // 想复活：把那条的 retired 改成 false（或删掉这个字段）。
    .filter((l) => l && l.retired !== true)
    .map((l) => {
      const t = l.tags || {}
      let score = 0
      const tc = String(t.civ || '').toLowerCase()
      // 文明：写了具体文明且与本局不符的，直接扣重分 —— 一条 english 的战法
      // 对 sultanate 不是"稍微不相关"，而是**错的建议**。实测它靠 phase+role
      // 拿到了 3.0 分并挤进了注入列表，所以必须有惩罚，不能只是不给分。
      if (tc && tc !== 'any' && tc !== '') {
        if (civ && (tc === civ || civ.startsWith(tc) || tc.startsWith(civ))) score += 3
        else if (civ) score -= 6
      } else {
        score += 1
      }
      const tp = String(t.phase || '').toLowerCase()
      if (tp && tp !== 'any' && phase && tp === phase) score += 2
      const ts = String(t.situation || '').toLowerCase()
      if (ts) {
        for (const s of situations) {
          if (s && (ts === s || ts.includes(s) || s.includes(ts))) {
            score += 4
            break
          }
        }
      }
      const tr = String(t.role || '').toLowerCase()
      if (tr && tr !== 'any' && roles.includes(tr)) score += 1
      // 置信度加权。没有这一条时，所有 situation 标签对不上（模组只产出 3 个警报名）、
      // civ:any 又都只 +1，整库退化成同分，只能靠 seq/100 那点新近加分排序 ——
      // 实测 2026-11-30：新提炼的 10 条全排在 11~20 名，只有 2 条进得了提示词。
      // 明确验过、带实测数字的战法（confidence=high）本就该排在前面。
      const conf = String(l.confidence || '').toLowerCase()
      if (conf === 'high') score += 1.5
      else if (conf === 'medium') score += 0.6
      // 新近加分。用 seq，缺失时从 id 里派生（str_042 -> 42）—— 库里没有 seq 字段
      // 时这个加分曾长期是 0，导致同分排序完全依赖"文件顺序"，末尾新写的战法永远
      // 进不了提示词。实测 2026-11-30：57 条库里 20 个注入位全部被文件顺序前 20 条
      // 占满，两家指挥官刚提炼的 17 条一条都进不来。
      // 权重刻意压低（max 1.0），这样"情境命中(+4)"永远能压过"新近"—— 老战法只要
      // 场景对上就仍然抢得回来。
      const seqNum = Number(l.seq) > 0
        ? Number(l.seq)
        : Number((String(l.id || '').match(/(\d+)/) || [])[1] || 0)
      score += Math.min(1.0, seqNum / 100)
      return Object.assign({}, l, { score })
    })
    .sort((a, b) => b.score - a.score || (b.seq || 0) - (a.seq || 0))
}

/**
 * 把选中的战法渲染成注入提示词的文本。**必须有字符预算**。
 *
 * 传纯字符串数组时退化为"整库最新优先"（兼容旧调用）；传 loadDoctrineLib 的
 * 返回值时按 selectDoctrine 的分数取前 maxLessons 条（默认 12，技能口径 5~8，
 * 留一点余量给"什么都匹配不上"的情况）。
 */
export function renderDoctrine(lessons, budgetChars = 6000, opts = {}) {
  if (!lessons || lessons.length === 0) {
    return '（战法库为空：按基本常识打，并在本局结束后总结出可复用的战法）'
  }
  const maxLessons = Number(opts.maxLessons) > 0 ? Number(opts.maxLessons) : 12
  const plain = typeof lessons[0] === 'string'
  const items = plain ? lessons.slice().reverse() : opts.ctx ? selectDoctrine(lessons, opts.ctx) : lessons.slice()
  const out = []
  let used = 0
  for (const it of items) {
    if (out.length >= maxLessons) break
    const text = plain ? it : it.lesson
    const line = '- ' + text
    if (used + line.length > budgetChars) break
    out.push(line)
    used += line.length
  }
  const dropped = lessons.length - out.length
  return (
    out.join('\n') +
    (dropped > 0 ? '\n（库里另有 ' + dropped + ' 条未注入：本局按 tags 相关性取了最相关的 ' + out.length + ' 条）' : '')
  )
}

// ------------------------------------------------------------------ 权威战斗脚本
// 参谋编制只在这里定义一次。调用者只决定「指挥哪些 AI 槽位」和「注入哪些战法」。
//
// 支持多 AI：players 可以是数组，仲裁者会同时写所有槽位的意图文件。只有一个槽位时
// 行为与旧版完全一致（P = 该槽位）。
export function buildBattleScript(playerIndex, doctrine) {
  const ps = Array.isArray(playerIndex) ? playerIndex.slice() : [playerIndex]
  return [
    'const PS = ' + JSON.stringify(ps) + ';',
    'const P = PS[0];',
    'const PLABEL = PS.map((n) => "p" + n).join("/");',
    'const D = ' + JSON.stringify(doctrine) + ';',
    'const A = args || {};',
    // ★ 2026-12-03: 原来的上界只有 `rounds`，而它只在「仲裁真的拍板」时才 +1（见
    // arbiterChain 的 `rounds++`）。war 席连续抛错、或只回空串时 `latest.war` 恒为 null，
    // 仲裁链就一直走 else 空转分支 ⇒ `rounds` 永远是 0 ⇒ 四个 while 一个都不退出，
    // 无人值守时会无限调用 agent()。
    // 代价：多一本每席计次 `tries`，每席拿自己的次数兜底。正常局（会报 matchOver 的）
    // 里仍然只有 `rounds < maxRounds` 起作用，maxRounds 的语义不变；`tries` 只在
    // 某一席坏掉、或者对局永远不报结束时才成为上界。
    'let over = "unknown", lastTick = -1, stall = 0, rounds = 0, badWar = 0, stopReason = null;',
    'const tries = { war: 0, dev: 0, audit: 0, arbiter: 0, idle: 0 };',
    'const roundCap = () => A.maxRounds || 900;',
    'const latest = { war: null, dev: null, audit: null };',
    '',
    'function tryParse(s) {',
    '  if (!s || typeof s !== "string") return null;',
    '  const a = s.indexOf("{"), b = s.lastIndexOf("}");',
    '  if (a < 0 || b <= a) return null;',
    '  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }',
    '}',
    '',
    'const pace = (sec) => "\\n【第一步先节拍】读数之前先调用一次 wait_agent，timeout_ms=" + (sec*1000) +',
    '  "，然后继续。这样你这一席的周期约 " + sec + " 秒。\\n";',
    '',
    'const common = (statePath) => "\\n【绝对规则】\\n1. 用 read 读 " + statePath + "（每 5 秒覆盖重写，永远最新）\\n" +',
    '  "2. 只提取与你职责相关的行\\n3. 返回严格 JSON，不要代码块、不要解释\\n" +',
    '  "4. JSON 必须含 tick（整数）与 matchOver\\n" +',
    // 第一轮就要拦住的状态：本机根本指挥不了这个 AI。
    // ⚠️ 注意判据是 canCommand，不是 aip=NOT-LOCAL —— 多人局里非本机 AI 靠广播
    // 是可以指挥的（见 parseState 里的说明），只有 canCommand=false 才是真死。
    '  "5. 开局先看 canCommand 字段。若为 false，立刻停止一切决策，只返回 " +',
    '  "{\\"role\\":\\"<你的角色>\\",\\"tick\\":N,\\"matchOver\\":\\"blocked\\",\\"reason\\":\\"<引用 aiHostWarning 的原因>\\"}，" +',
    '  "不要尝试写任何策略文件 —— 那不会有任何效果。" +',
    '  "canCommand=true 时照常指挥，即使 aiHostedLocally=false（那是靠广播指挥，属正常）。\\n";',
    '',
    'const warPrompt = (s) => pace(A.warPaceSec || 10) + "你是「作战参谋」，负责 " + PLABEL + " 的军队。\\n" +',
    '  "唯一能决定：部队打向哪里。唯一参数：\\n  ai_target_kind = enemy_landmark | enemy_tc | enemy_army | enemy_building | none\\n" +',
    '  "（none = 不进攻。但不要一遇劣势就选 none —— 有机会袭扰时应出击）\\n" +',
    '  common(s) +',
    '  "【战力判据】state.txt 的 strength=（引擎综合战力 1.0=我们赢 0.0=对方赢，已含兵种/科技/buff）、" +',
    '  "hp=（实时血量加权耐久）、units=（每种单位实时 hp 与 spd）。以 strength 为准，绝不数人头。\\n" +',
    '  "默认守则（可基于战术判断突破）：<0.35 不要选 enemy_army 但可以打游击；0.35~0.6 可打 enemy_building；大于 0.6 才考虑 enemy_army。\\n" +',
    '  "游击：若 units= 显示我方移速占优（骑兵 spd 7.5 对敌方 5.0），即使 strength 低也应袭扰——打落单、拆外围、逼回防。不要因为 strength 低就永远只选 none。\\n" +',
    '  "【边界】不能改采集/科技/姿态。\\n" +',
    '  "返回：{\\"role\\":\\"war\\",\\"tick\\":N,\\"matchOver\\":\\"unknown\\",\\"ai_target_kind\\":\\"none\\",\\"reason\\":\\"引用 strength\\",\\"confidence\\":\\"high\\"}\\n" +',
    '  "【战法】" + D;',
    '',
    'const devPrompt = (s) => pace(A.devPaceSec || 20) + "你是「发展参谋」，负责 " + PLABEL + " 的经济。\\n" +',
    '  "唯一能决定：采集配比（四者之和 = 1.00）。\\n" + common(s) +',
    '  "【边界】不能决定军队目标和姿态。\\n" +',
    '  "【特别注意】看累积趋势。单一资源权重超 0.45 必须警惕反向失衡——每次调权重要同时检查另一种资源是否已见底。\\n" +',
    '  "返回：{\\"role\\":\\"dev\\",\\"tick\\":N,\\"matchOver\\":\\"unknown\\",\\"ai_gather_food\\":0.45,\\"ai_gather_wood\\":0.34,\\"ai_gather_gold\\":0.20,\\"ai_gather_stone\\":0.01,\\"reason\\":\\"引用具体数字\\"}\\n" +',
    '  "【战法】" + D;',
    '',
    'const auditPrompt = (s) => pace(A.auditPaceSec || 60) + "你是「督察」。不能决定任何参数，只报系统性异常。\\n" +',
    '  common(s) +',
    '  "【盯四类】①资源失衡（某资源堆到 1000+ 而另一种个位数）②军队停滞 ③发展落后 30% 以上 ④strength 长期低于 0.35 且无改善\\n" +',
    '  "返回：{\\"role\\":\\"audit\\",\\"tick\\":N,\\"matchOver\\":\\"unknown\\",\\"findings\\":[]}\\n" +',
    '  "无异常就空数组。不要编造。";',
    '',
    'function arbiterPrompt(s, strategyPath) {',
    '  const paths = Array.isArray(A.strategyPaths) && A.strategyPaths.length ? A.strategyPaths : [strategyPath];',
    '  return "你是「方面军仲裁者」，负责 " + PLABEL + "，唯一有写权限的角色。\\n" + common(s) +',
    '    "【三份提案】\\n作战：" + (latest.war || "（无）") + "\\n发展：" + (latest.dev || "（无）") + "\\n督察：" + (latest.audit || "（无）") + "\\n" +',
    '    "【职责】自己读 state.txt 核实，然后：\\n" +',
    '    "1. 战力判据用 strength=（1.0=我们赢 0.0=对方赢，已含兵种/科技/buff）：<0.35 只能 defense 或 target=none；0.35~0.6 守势攒兵；大于 0.6 才考虑 offense。绝不数人头。\\n" +',
    '    "2. 决定全局姿态 ai_pose（作战只能提议，你拍板）。精确名：age_up/capture_point/combat/combat_naval/defense/economy/offense/ranged/religion/siege/upgrade/wall（是 defense 不是 defend、offense 不是 attack）\\n" +',
    '    "3. 采纳或修正采集配比（与督察冲突以督察为准）\\n" +',
    '    "4. 采纳或否决作战目标\\n" +',
    '    "5. 用 write 写意图文件，逐行 key=value。本局你要写 " + paths.length + " 个文件：" + paths.join(" 、 ") + "\\n\\n" +',
    '    "# <一句话理由：为什么这么改；否决了谁>\\nai_intent_enable=1\\nai_gather_food=...\\nai_gather_wood=...\\n" +',
    '    "ai_gather_gold=...\\nai_gather_stone=...\\nai_pose=...\\nai_pose_weight=...\\nai_target_kind=...\\n" +',
    '    (paths.length > 1 ? "（多个 AI 时每个文件都要写；内容相同的可以写同样的值，各自的槽位不同、不要漏）\\n" : "") +',
    '    "\\n" +',
    '    "【铁律】四资源权重和=1.00；否决作战目标时必须写 ai_target_kind=none；单一资源超 0.45 要说明为什么不怕反向失衡。\\n" +',
    '    "最后只回一行：ARBITER tick=N pose=X gather=f/w/g/s target=Y\\n" +',
    '    "【战法】" + D;',
    '}',
    '',
    'function decisionSig(s) {',
    '  const j = tryParse(s);',
    '  if (!j) return "raw:" + String(s || "").slice(0, 60);',
    '  return JSON.stringify({ t: j.ai_target_kind || null, f: j.ai_gather_food, w: j.ai_gather_wood,',
    '    g: j.ai_gather_gold, st: j.ai_gather_stone, n: (j.findings || []).length });',
    '}',
    '',
    'async function seat(nm, promptFn) {',
    // ★ 2026-12-03: 每席自己的调用次数也当上界。原来看的 `rounds` 是仲裁拍板次数，
    // 席位故障时它根本不涨（见文件开头那段），于是这一席会一直重试下去。
    '  while (over === "unknown" && rounds < roundCap() && tries[nm] < roundCap()) {',
    '    tries[nm]++;',
    '    let r = null;',
    '    try { r = await agent(promptFn(A.statePath), { label: A.matchId + "-" + nm, phase: nm }); }',
    '    catch (e) { log(nm + " err: " + e); }',
    '    if (r) {',
    '      latest[nm] = r;',
    '      const s = tryParse(r);',
    '      if (s) {',
    '        if (s.matchOver && s.matchOver !== "unknown") { over = s.matchOver; stopReason = nm + " 报 matchOver=" + s.matchOver; log(nm + ": matchOver=" + s.matchOver); }',
    '        if (typeof s.tick === "number") {',
    '          if (s.tick === lastTick) { stall++; if (stall >= 12) { over = "stalled"; stopReason = "tick 连续 12 轮停在 " + s.tick + "，判定中断"; log("tick 连续 12 轮不动，判定中断"); } }',
    '          else { stall = 0; lastTick = s.tick; }',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
    '',
    'async function arbiterChain() {',
    '  let lastSig = "";',
    // ★ 2026-12-03: 空转分支也要计次，否则 war 席不交提案时这条链和三个 seat 一起
    // 空转到天荒地老（`rounds` 只在拍板时涨）。`badWar` 再往前一步：war 席交不出
    // **可解析的**提案（抛错 / 空串 / 非 JSON 都算），那不是「对局还在打」，是席位
    // 坏了 —— 几分钟内就说清楚，不要等 maxRounds 才收尾（每拍空转 10 秒，900 拍
    // 是 2.5 小时）。只在 idle 分支计数：提案每次都在变说明席位活着，那时 `rounds`
    // 自己在涨，不缺这个兜底。阈值的代价：给得太大等于没有，给得太小会误杀一个只是
    // 开局慢的席位，24 拍 ≈ 4 分钟。
    '  while (over === "unknown" && rounds < roundCap() && tries.arbiter < roundCap()) {',
    '    tries.arbiter++;',
    '    const sig = decisionSig(latest.war) + "|" + decisionSig(latest.dev) + "|" + decisionSig(latest.audit);',
    '    if (latest.war && sig !== lastSig) {',
    '      lastSig = sig; rounds++;',
    '      try { await agent(arbiterPrompt(A.statePath, A.strategyPath), { label: A.matchId + "-arbiter", phase: "arbiter" }); }',
    '      catch (e) { log("arbiter err: " + e); }',
    '    } else {',
    '      tries.idle++;',
    '      try { await agent("调用 wait_agent(timeout_ms=10000) 一次，然后只回 ok", { label: A.matchId + "-idle" }); } catch (e) {}',
    '      const warOk = !!latest.war && tryParse(latest.war) !== null;',
    '      if (!warOk && ++badWar >= (A.warSeatDeadAfterRounds || 24)) {',
    '        over = "stalled";',
    '        stopReason = "war 席调用 " + tries.war + " 次、仲裁空转 " + tries.idle + " 次，始终没交出可解析的提案 —— 按席位故障收尾，不是对局结束";',
    '        log(stopReason);',
    '      }',
    '    }',
    '  }',
    // 链自己撞上界时（而不是被某个席位判了 matchOver），result 不能还是 "unknown" ——
    // 那恰好就是「正常结束」和「用完预算」看起来一样的老毛病。
    '  if (over === "unknown") { over = "exhausted"; stopReason = "maxRounds=" + roundCap() + " 用尽（拍板 " + rounds + " 次 / 迭代 " + tries.arbiter + " 次）"; log(stopReason); }',
    '}',
    '',
    'phase("战斗");',
    'log("match=" + A.matchId + " players=" + PLABEL);',
    'await Promise.all([ seat("war", warPrompt), seat("dev", devPrompt), seat("audit", auditPrompt), arbiterChain() ]);',
    // ★ 2026-12-03: 调用方要能看出「哪个席位跑了几轮」。原来只回 arbiterRounds，
    // 席位坏掉时它恒为 0、result 恒为 unknown，跟「正常结束」看不出区别。
    // `seatCalls.idle` 是仲裁空转次数，不是席位。
    'return { matchId: A.matchId, result: over, stopReason, lastTick, arbiterRounds: rounds, seatCalls: tries };',
  ].join('\n')
}

// ------------------------------------------------------------------ 意图文件：白名单与保留
/**
 * `feiyu_intent` **会写**的键（也是它唯一允许覆盖的键），顺序与模组
 * `AI_ParsePlayerIntent` 的读取顺序逐字对齐（人读起来也按这个顺序顺）。
 *
 * 这个表有两个用途，必须**同一份**：
 *   ① 组装 body 的顺序；
 *   ② 判断「现有文件里哪些行是外来户」—— 不在这张表里的键（`ai_stage_*`、
 *      `ai_scan_every` / `ai_apply_every` / `ai_econ_every` …）会被原样保留，
 *      见 preservedIntentLines。
 *
 * `apply_at_tick` 是**本工具自己写**的键（为什么写、LEAD 怎么来的见 APPLY_AT_LEAD_SIMTICK），
 * 但它有一个前提：读得到 state.txt 的 `simtick=`。读不到时工具**不写**这个字段，
 * 那种情况下调用方会把这个名字从白名单里去掉（`preservedIntentLines` 的 `knownKeys`），
 * 于是使用者手写的那一行会被原样保留 —— 而不是被当成「本工具上次写的旧行」删掉。
 */
export const INTENT_KEY_ORDER = [
  'ai_intent_enable',
  'apply_at_tick',
  'ai_gather_food', 'ai_gather_wood', 'ai_gather_gold', 'ai_gather_stone',
  'ai_pose', 'ai_pose_weight',
  'ai_build_squad', 'ai_build_production', 'ai_build_defensive', 'ai_build_upgrade',
  'ai_build_popcap', 'ai_build_landmark', 'ai_build_resource_gatherer',
  'ai_build_resource_dropoff', 'ai_build_expansion_base', 'ai_build_player_upgrade',
  'ai_build_siege_weapon', 'ai_build_ability', 'ai_build_depletable_resource',
  'ai_build_infinite_resource',
  'ai_ability',
  'ai_command',
  'ai_target_kind', 'ai_target_x', 'ai_target_z',
  'ai_target_plan', 'ai_target_leash', 'ai_target_range',
]

/**
 * 从一份现有的 `strategy_pN.txt` 里挑出「**不是** feiyu_intent 写的」那些行，原样返回。
 *
 * ## 为什么需要它
 *
 * `feiyu_intent` 是**整文件覆盖**：拼一个 head（`# 理由` + `ai_intent_enable`）再把
 * 白名单字段按 INTENT_KEY_ORDER 拼成 body，然后整体写盘。于是**任何不在白名单里的行都会消失**。
 * 而模组这一周新增了好几条这样的键族，插件一个都不写：
 *
 *   · `ai_stage_count` / `ai_stage_<n>_at` / `ai_stage_<n>_<扁平键>` —— 定时意图时间线；
 *   · `ai_scan_every` / `ai_apply_every` / `ai_econ_every` —— 节拍三键。
 *
 * 它们是**使用者手写进文件**的（工具不带这些参数，DETAIL.md §4.4 C 就是这么教的）。
 * 所以「手写一份时间线，下一次指挥官的 feiyu_intent 一调就全没了」是一个完整闭环里的
 * 自相矛盾：模组有 7000 行在解析，插件里零个写者，文档却教你手写。
 *
 * `apply_at_tick` 是个特例：它原本也在上面这一列，2026-12-01 挪进了白名单 ——
 * 它是多人掉同步的最后一个真因（见 APPLY_AT_LEAD_SIMTICK），必须由工具写。
 * 于是它有两套口径，调用方按情况选：
 *   · 工具写得出锚点（读到了 simtick）→ 它在白名单里，旧的那一行**被替换**，
 *     免得文件里出现两个同名键（模组取哪一个看运气）；
 *   · 工具写不出（读不到 simtick）→ 调用方传 `knownKeys` 把它从白名单里去掉，
 *     使用者手写的那一行原样保留。
 *
 * ## 保留规则（刻意保守：宁多留，不删）
 *
 * 逐行看现有文件：
 *   · 空行 → 丢（重排后没有意义）
 *   · 白名单里的 `key=...` → 丢（这次由 fields 重新生成，**包括不在本次参数里的**）
 *   · `# [feiyu_intent] ...` → 丢（这是我们自己写的理由注释，下次会重写一行新的）
 *   · `# <matchId>: seeded by feiyu_mission` → 丢（见下面 ⚠️）
 *   · 其余一律**原样保留**：外来的 `key=value`（`ai_stage_*` 等）、使用者自己的
 *     `#` 注释、看不懂的行。保留顺序 = 文件里的原始顺序。
 *
 * ⚠️ 种子标记必须丢掉：`feiyu_mission` 靠「文件头是不是种子 / 是不是 enabled=0」
 * 决定要不要覆盖这个文件。那个标记要是被我们当外来行留下来，下一次开局它就会把
 * 整份文件（包括玩家手写的时间线）判成"还只是种子"然后覆盖掉 —— 比不保留更糟。
 *
 * 保留的行由调用方**接在 body 之后**写出（不改它们之间的相对顺序；
 * 模组解析并不依赖顺序，但人是按顺序读的）。
 *
 * @param {string} existingText 现有文件正文（读不到就给 ''）
 * @param {object} [opts] `{ knownKeys, knownPatterns }` 覆盖白名单（自测用）
 *   `knownPatterns` 是**额外**的键名正则（非全局、无 g 标志）。加它是因为
 *   `ai_stage_*` 的键名是动态的（`ai_stage_<n>_<字段>`），放不进定长的 knownKeys；
 *   只有本次真的要重写时间线时调用方才传 `/^ai_stage_/`，否则手写的照旧保留。
 * @returns {Array<{line: string, key: string|null}>} key=null 表示注释/非 key=value 行
 */
export function preservedIntentLines(existingText, opts = {}) {
  const known = new Set(Array.isArray(opts.knownKeys) ? opts.knownKeys : INTENT_KEY_ORDER)
  const patterns = Array.isArray(opts.knownPatterns) ? opts.knownPatterns : []
  const isKnown = (key) => known.has(key) || patterns.some((re) => re instanceof RegExp && re.test(key))
  const kept = []
  // 容得下 UTF-8 BOM：PowerShell 的 `Set-Content -Encoding UTF8` 和部分编辑器的
  // 「带 BOM 保存」会把它塞在文件头。不剥掉的话第一行的 key= 认不出来，会被当成
  // 外来行原样留着 —— 于是文件里出现一条模组解析不了（被静默忽略）的重复键。
  const text = String(existingText ?? '').replace(/^\uFEFF/, '')
  for (const rawLine of text.split(/\r?\n/)) {
    // 只裁行尾空白：保留原缩进，写回去还是人写的样子。
    const line = rawLine.replace(/\s+$/, '')
    const t = line.trim()
    if (t === '') continue
    if (/^#\s*\[feiyu_intent\]/i.test(t)) continue
    if (/^#\s*\S+:\s*seeded by feiyu_mission/i.test(t)) continue
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(t)
    if (m && isKnown(m[1])) continue
    kept.push({ line, key: m ? m[1] : null })
  }
  return kept
}

// ------------------------------------------------------------------ 插件
export function apply(ctx, config) {
  // gameDir 留空 = 自动检测。把探测结果缓存住（注册表调用有几十毫秒开销），
  // 并把「最终生效目录」与「来源」告诉设置页和工具输出，玩家才知道读的是哪。
  let detectedGameDir = null
  const detectOnce = () => {
    if (detectedGameDir === null) {
      try {
        detectedGameDir = detectGameDir()
      } catch {
        detectedGameDir = path.join(os.homedir(), 'Documents', GAME_SUBPATH)
      }
    }
    return detectedGameDir
  }
  const gameDirOf = () => {
    const configured = pick(config, 'gameDir')
    return configured ? configured : detectOnce()
  }
  const gameDirSource = () => (pick(config, 'gameDir') ? '设置页填写' : '自动检测')
  // 战报默认放在游戏用户目录旁边，玩家一眼能找到；留空即用默认。
  const reportsDirOf = () => {
    const configured = pick(config, 'reportsDir')
    return configured ? configured : path.join(gameDirOf(), 'feiyu-reports')
  }
  // 战法库默认也放在游戏用户目录旁边。
  const doctrineLibOf = () => {


    const configured = pick(config, 'doctrineLibPath')
    return configured ? configured : path.join(gameDirOf(), 'feiyu-strategy.json')
  }

  // ---- 战法库备份：写之前先留一份改前的状态 ----
  //
  // 这是一个**只写不读**的保险箱，插件永远不会拿它当战法库用。
  // 两个落点：
  //   <库>.backup.json            滚动镜像，永远保存「最后一次写之前」的样子
  //   <库>.history/<时间戳>.json  同一份内容按时间留档，只留最近 20 份
  //
  // 为什么在**写之前**备份，而不是写之后：备份的用途是「我把库改坏了 / 删错了一条」，
  // 那种时候你需要的是**改之前**那份。所以 .backup.json 永远是一份「已知良好」的状态 ——
  // 主库哪怕是坏 JSON，备份也仍然能直接拿去覆盖回去。
  //
  // 内容没变就不写（和滚动镜像比对），避免每局刷一份一模一样的快照。
  const HISTORY_KEEP = 20
  /**
   * 写一份改前的备份，并**如实回报做成了没有**。
   *
   * 返回 { ok, rollingOk, unchanged, rolling, history, error }：
   *   ok=true                  → 滚动镜像（+ history 快照）都就绪，或者内容没变、镜像里已经是它
   *   ok=true, unchanged=true  → 内容与镜像相同，没有重写；此时镜像内容 = 当前状态，仍然可回滚
   *   ok=false, rollingOk=true → 镜像写进去了，history 快照失败（可回滚，但没有按时间留档）
   *   ok=false, rollingOk=false→ 镜像都没写进去，这一份「改前状态」已经不存在
   *
   * ★ 2026-12-03: 以前把异常整个吞掉、也不返回成功与否，于是「恢复前那份也备份了」这句话
   * 完全没人验证 —— 磁盘满 / 目录只读时备份根本没落盘，note 照样那么写，使用者以为恢复
   * 可逆，真反悔时发现备份是旧的或不在。失败必须能被调用方读到，再由它决定怎么措辞。
   */
  const backupDoctrineLib = async (preContent) => {
    const libPath = doctrineLibOf()
    const dir = path.dirname(libPath)
    const base = path.basename(libPath).replace(/\.json$/i, '')
    const rolling = path.join(dir, base + '.backup.json')
    let rollingOk = false
    try {
      let prev = null
      try {
        prev = await readFile(rolling, 'utf8')
      } catch {
        prev = null
      }
      if (prev === preContent) return { ok: true, unchanged: true, rollingOk: true, rolling, history: null, error: null }
      await writeFile(rolling, preContent, 'utf8')
      rollingOk = true
      const hdir = path.join(dir, base + '.history')
      await mkdir(hdir, { recursive: true }).catch(() => {})
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
      const snap = path.join(hdir, stamp + '.json')
      await writeFile(snap, preContent, 'utf8')
      const files = (await readdir(hdir).catch(() => [])).filter((f) => /\.json$/i.test(f)).sort()
      while (files.length > HISTORY_KEEP) {
        const victim = files.shift()
        await unlink(path.join(hdir, victim)).catch(() => {})
      }
      return { ok: true, unchanged: false, rollingOk, rolling, history: snap, error: null }
    } catch (e) {
      /* 备份是保险，绝不能因为它失败而让主流程失败 —— 但失败这件事要交回给调用方 */
      return { ok: false, unchanged: false, rollingOk, rolling, history: null, error: String(e?.message ?? e) }
    }
  }

  // ---- 首次运行时播种战法库 ----
  //
  // 战法库被**刻意**当作使用者的个人资产。仓库里只带 10 条「怎么用这套工具」
  // 加基础 RTS 常识的种子（knowledge/strategy-seed.json），够新装的人开局有东西可查，
  // 但不会把别人踩出来的洞察直接送出去。
  //
  // 播种规则只有一条：**目标文件不存在时才复制**。存在就一个字都不动 ——
  // 一旦开始用，这份文件就归使用者了，插件再也不碰它。所以升级插件不会覆盖积累。
  //
  // 种子本身可以随时更新（比如把最基础的几条换成更好的），但那只影响新装的人；
  // 老用户想看新版种子，自己去看 knowledge/strategy-seed.json 就行。
  //
  // 整段 best-effort：游戏目录可能还没创建（没装游戏/没跑过），那就下次再说。
  void (async () => {
    try {
      const libPath = doctrineLibOf()
      const seedPath = path.join(HERE, 'knowledge', 'strategy-seed.json')
      const hasSeed = await stat(seedPath).then(() => true).catch(() => false)
      if (!hasSeed) return
      const hasLib = await stat(libPath).then(() => true).catch(() => false)
      if (hasLib) return
      await mkdir(path.dirname(libPath), { recursive: true }).catch(() => {})
      await copyFile(seedPath, libPath)
      ctx.logger?.info?.(`[feiyu] 战法库不存在，已从种子播种到 ${libPath}`)
    } catch (e) {
      ctx.logger?.warn?.(`[feiyu] 播种战法库失败（不影响使用）：${String(e?.message ?? e)}`)
    }
  })()

  // 最近一次调用本插件工具的会话。设置页没勾选 wakeSessions 时回退到它，
  // 这样「在同一会话里调过一次 feiyu_status」就能自动成为唤醒目标。
  let lastSession = null
  const remember = (exec) => {
    const id = exec?.agent?.id
    if (id) lastSession = String(id)
  }
  const wakeTargets = () => {
    const configured = pick(config, 'wakeSessions') || []
    const list = Array.isArray(configured) ? configured.filter(Boolean) : []
    if (list.length > 0) return { list, source: '设置页勾选' }
    if (lastSession) return { list: [lastSession], source: '最近调用过 feiyu_* 的会话' }
    return { list: [], source: '无（请在设置里勾选唤醒目标会话）' }
  }

  ctx.tools.register(
    defineTool({
      name: 'feiyu_status',
      description:
        '读取《帝国时代 IV》大肥鱼模组正在观察的实时战况：每个玩家的资源/村民/军队/军队耐久、引擎算出的综合战力比 strength、每种单位的实时血量与移速、警报，以及是否已接入大脑。返回 matchOver，调用者可据此判断对局是否已分出胜负。' +
        '\n**这个工具还返回趋势，不只是快照 —— 预判要用它。**' +
        '`armyTrend.byPlayer[N]` 由连续采样 state.txt 的 `army pN at=x,z` 推出：' +
        '`velocity`（格/秒，含 x/z 分量与 speed）、`etaToOurTC`（秒，按 distToOurTC 的收缩速度外推，**正在远离时是 null**）、' +
        '`approachSpeedGps`（格/秒）、`milPerMin` / `bldPerMin`（每分钟增减）、`sampleAgeSec`（这条速度最新的数据点是几秒前观测到的）、`windowSec`（时间窗）。' +
        '单位在 `armyTrend.units` 里逐项写明。' +
        '为什么需要趋势：意图文件每 1 拍（= 5 秒）应用一次，你读到的是 ≥5 秒前的快照、写出的指令 5~10 秒后才生效，' +
        '中间这 ~10 秒骑兵能跑 40 格，正好盖住一次小规模交战。' +
        '\n⚠️ `velocity` / `etaToOurTC` 为 null 时**一定带 `velocityReason` / `etaReason`**（热身中 / 两次采样间隔 <2 秒 / 同一个 tick 没更新 / 敌人在远离），**别把 null 当 0 用**。' +
        '第一次读必然没有速度：每 5 秒左右读一次、至少两次（`tick=` 要变），才有速度。' +
        '拿速度做提前量请走 `feiyu_intent` 的 `leadSeconds`；`armyTrend.newData=false` 表示这次读到的是同一个 tick（不是新数据，速度不会被算成 0）。',
      output: jsonOutput(),
      parameters: {
        statePath: {
          type: 'string',
          description: '覆盖 state.txt 路径。默认用配置里的游戏目录。',
        },
        // ★ 2026-12-03: `parseState` 的 `opts.playerIndex` 从来没被任何一个调用点传过
        // （7 处全空），于是它永远只用 `relation=ours` 那一行 —— 模组的**锚点 AI**
        // （AI_DeterministicLocal；人类是 ally-human / enemy-human，永远轮不到 ours）。
        // 代价：调用方没法要「另一个玩家」的视角 —— 指挥的不是锚点那个 AI 时，这边按
        // 锚点算、feiyu_mission 按 players[0] 算，同一份 state 得出两套情境
        // （start_res_high / mil_zero / resource_hoarding 全挂在它上面）。
        // 只加**可选**入参：不传就还是旧口径，改默认值会打破别人的调用。
        player: {
          type: 'number',
          description:
            '要按谁的视角算（可选，引擎玩家编号 1-8，取自本工具返回的 players 列表）。' +
            '不传时按 state.txt 里 relation=ours 的那个玩家算 —— 那是模组的锚点 AI（本机托管、被指挥的那个），人类在文件里是 ally-human / enemy-human；' +
            '指挥的不是锚点 AI、或者想看人类盟友的资源档，就传它。' +
            '影响情境推导（起手资源档位 start_res_high、mil_zero、no_army_despite_ranged、resource_hoarding 等）—— 不同玩家的开局资源不同，档位会跟着变。' +
            '⚠️ 起手资源每局只记「第一次读到的那一份」（START_RES 是本模块的单例）：传 player 只改这一次的读法 —— 若这恰好是本局第一次读，记下的就是那个玩家的起手值，之后 feiyu_mission 也沿用它。',
        },
      },
      async execute(args, exec) {
        remember(exec)
        const p = args.statePath || path.join(gameDirOf(), 'state.txt')
        // ★ 2026-12-03: 只有把 player 传进去，parseState 才会用「你指定的那个玩家」
        // 记起手资源（它自己只会退回 relation=ours，也就是锚点 AI）。不传时是 undefined
        // ⇒ Number.isFinite 为假 ⇒ 与旧行为逐字一致。
        const viewPlayer = Number.isFinite(Number(args.player)) ? Number(args.player) : undefined
        const state = parseState(await readFile(p, 'utf8'), { playerIndex: viewPlayer })
        const wt = wakeTargets()

        // 诊断：workflowEngine 挂在 agent 预设作用域，Host 插件的 ctx 可能看不到它。
        // 这里只做只读探测，找出到底哪条路径能拿到它。
        const diag = {}
        const probe = (label, fn) => {
          try {
            const v = fn()
            diag[label] = v === undefined ? 'undefined' : v === null ? 'null' : typeof v
          } catch (e) {
            diag[label] = 'throws: ' + String(e?.message ?? e).slice(0, 80)
          }
        }
        probe('ctx.workflowEngine', () => ctx.get('workflowEngine'))
        probe('ctx.sessionController', () => ctx.get('sessionController'))
        probe('ctx.agents', () => ctx.get('agents'))
        probe('agent.ctx', () => exec?.agent?.ctx)
        probe('agent.ctx.workflowEngine', () => exec?.agent?.ctx?.get?.('workflowEngine'))
        probe('agent.ctx.sessionController', () => exec?.agent?.ctx?.get?.('sessionController'))
        probe('agentKeys', () => (exec?.agent ? Object.keys(exec.agent).join(',') : undefined))

        return {
          // ★ 2026-12-03: `ok` used to be a literal `true` here, so feiyu_status
          // answered "fine" even when state.txt was half-written (complete=false),
          // the self-check reported a conflict, or this machine cannot command the
          // AI (canCommand=false). Callers read `ok` first and stop --- today that
          // is exactly how a mission read "ok:true, AI is being commanded" while
          // nothing was reaching the AI.
          //
          // Reading the file successfully is now `fileRead`. `ok` means the state
          // is actually usable.
          ok: state.complete !== false && state.canCommand !== false,
          fileRead: true,
          path: p,
          // 把本会话 id 暴露出来：设置页的「唤醒目标」要填的就是它。
          thisSession: exec?.agent?.id ? String(exec.agent.id) : null,
          wakeTargets: wt.list,
          wakeSource: wt.source,
          // 目录排查信息：玩家排查「读不到文件」时最需要的三行就是这三行。
          gameDir: gameDirOf(),
          gameDirSource: gameDirSource(),
          reportsDir: reportsDirOf(),
          doctrineLib: doctrineLibOf(),
          _diag: diag,
          ...state,
          // 当前战况推出的情境标签：调用方可以直接拿其中任一条去查 feiyu_doctrine。
          // ★ 2026-12-03: 必须和上面 parseState 用同一个视角 —— 否则起手资源按传进来的
          // 那个玩家记、时代/兵数按 relation=ours 的锚点 AI 读，两条推导来自不同玩家。
          // viewPlayer 为空时两边都退回 ours，与旧版一致。
          situations: deriveSituations(state, viewPlayer),
          // 这份 situations 到底是谁的：传了 player 但它不在这份 state 里时，parseState
          // 与 deriveSituations 都会静默退回 relation=ours —— 显式写出来，省得人对着
          // 「我明明传了 p3」猜。null = 连 ours 都没有。
          situationsPlayer:
            (viewPlayer !== undefined && state.players.some((x) => x.player === viewPlayer)
              ? viewPlayer
              : state.ours
                ? state.ours.player
                : null),
          // 每玩家的编队注册表（id + 短蓝图）：人工排查 / 日志对照用。
          // 模组按 id 记编队，没有「全部军队」这种写法。
          unitsByPlayer: state.unitsByPlayer || {},
          // 模组自检。CONFLICT 表示「这一份 state 里有自相矛盾的地方」——
          // 周围的字段都可能是旧的，必须回 scarlog 查原始事实再下判断。
          selfcheck: state.selfcheckOk ? 'ok' : state.selfcheckConflicts.length ? 'CONFLICT' : 'absent',
          selfcheckConflicts: state.selfcheckConflicts,
          // 两端 mod 版本：null = 单机局，或模组是旧版（没有 netver= 行）。
          netVersion: state.netVersion,
          // 最显眼的位置放最致命的警告。这里统一排一次序，warning 就是第一条：
          //   ① 两端 mod 版本不一致 —— 数据本身按错的布局解码，最致命
          //   ② 模组自检矛盾 —— 整份数据可疑
          //   ③ aiHostWarning —— AI 不在本机托管，写再多意图也不生效
          // 单机局 state.netVersion 为 null，① 不产出任何东西（不污染单机返回体）。
          ...(() => {
            const nv = state.netVersion
            const warnings = [
              ...(nv && nv.mismatch
                ? [
                    `⚠️ 两端 mod 版本不一致（本机 ${nv.ours ?? '?'} / 对端 ${nv.peer ?? '?'}）。` +
                      `广播载荷会按本机布局解码，字段错位后两端跑的不是同一个 AI —— 这局必定掉同步。` +
                      `先把两端换成同一个 .sga 再指挥：否则其它每一条指令都是在给一场注定分叉的对局写命令。`,
                  ]
                : []),
              ...(state.selfcheckConflicts.length
                ? [
                    `⚠️ 模组自检发现矛盾：${state.selfcheckConflicts.join(', ')}。` +
                      `这些字段可能不可信（本项目一天撞过 10 次同类），请去 scarlog 核实原始事实再决策。`,
                  ]
                : []),
              ...(state.aiHostWarning ? [state.aiHostWarning] : []),
            ]
            return warnings.length ? { warning: warnings[0], warnings } : {}
          })(),
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'feiyu_mission',
      description:
        '开始指挥一局：先检查这个 AI 能不能在本机被指挥（aip=），把没点名的槽位置为禁用，为受控 AI 种下初始意图，然后返回一份**常驻编制的用人手册**（每阵营 1 个阵营指挥官 + 3 个参谋，全程用 send_message 复用，参谋用 feiyu_goal 自转）。支持同时指挥多个 AI。',
      output: jsonOutput(),
      parameters: {
        players: {
          type: 'array',
          items: { type: 'number' },
          description: '要指挥的 AI 槽位列表，每个 1-8，取自 feiyu_status 的玩家列表。多 AI 同时接管时全部填入。',
        },
        playerIndex: {
          type: 'number',
          description: '单个 AI 槽位的简写（等价于 players:[n]），保留兼容。',
        },
        doctrine: {
          type: 'string',
          description: '本局战法文本。省略则自动从战法库读取（取前若干条，受长度预算限制）。',
        },
        matchId: { type: 'string', description: '本局标识，用于代理命名与战报。默认取当前时间戳。' },
        statePath: { type: 'string', description: '覆盖 state.txt 路径。' },
        maxRounds: { type: 'number', description: '仲裁轮次安全上限，默认 900。' },
      },
      async execute(args, exec) {
        const parent = exec.agent
        if (!parent) throw new Error('feiyu_mission 需要一个调用方 agent')

        // ---- 槽位（单/多兼容）----
        let players = Array.isArray(args.players) ? args.players.filter((n) => Number.isFinite(n)) : []
        if (players.length === 0 && Number.isFinite(args.playerIndex)) players = [args.playerIndex]
        if (players.length === 0) {
          throw new Error('必须指定要指挥的 AI 槽位：用 players:[1,3] 或 playerIndex:1。槽位号取自 feiyu_status 的玩家列表（relation=ours 的 player）。')
        }
        const maxAI = Number(pick(config, 'maxDrivenAI')) || 4
        if (players.length > maxAI) {
          throw new Error(`本局要求接管 ${players.length} 个 AI，超过设置里的上限 ${maxAI}。请调高 maxDrivenAI，或减少槽位。`)
        }

        const statePath = args.statePath || path.join(gameDirOf(), 'state.txt')
        const strategyPaths = players.map((n) => path.join(gameDirOf(), `strategy_p${n}.txt`))

        // ---- 委派深度检查 ----
        //
        // 这套编制要求 lead(0) → 阵营指挥官(1) → 参谋(2)，也就是 maxDepth 至少 2。
        // 而 @deepseek-ai/dsh-subagent 的 maxDepth **默认是 1**，出厂状态下子代理
        // 派不出孙代理 —— 参谋根本建不出来，整个编制静默塌成两层。
        //
        // 所以这里必须主动读一遍并大声说出来：宁可开局就明确告诉你改哪个字段，
        // 也不要让你看着"任务已启动"然后等一个永远不出现的参谋。
        let delegationDepth = null
        try {
          const sa = ctx.get('subagents')
          if (sa && typeof sa.resolveMaxDepth === 'function') {
            delegationDepth = sa.resolveMaxDepth(undefined)
          }
        } catch {
          /* 服务读不到就不阻断，下面的警告里会说明 */
        }
        const depthWarning =
          delegationDepth === null
            ? '⚠️ 读不到委派深度设置。若下面建不出参谋（孙代理），请把 profile 的 ' +
              'cordis.patch.yml 里 `- id: subagent` 的 `maxDepth` 改成 2（出厂默认是 1）。'
            : delegationDepth < 2
              ? `⚠️ 当前 maxDepth=${delegationDepth}，而编制需要 2（lead → 阵营指挥官 → 参谋）。` +
                `现在参谋（孙代理）建不出来，只能降级成"阵营指挥官自己兼任三职"。` +
                `修法：在 profile 的 cordis.patch.yml 加上 / 改成\n` +
                `    - id: subagent\n` +
                `      config:\n` +
                `        maxDepth: 2\n` +
                `        maxActiveSubagents: 16\n` +
                `（这两个都是 volatile 字段，改完即时生效，不用重启 DSH）`
              : null

        // ---- 硬性前置：读 state.txt，确认这个 AI 真能被本机指挥 ----
        // 这一步不做的话，玩家会看到「任务已启动、参谋团在跑、AI 一动不动」，
        // 而这在多人里是最常见的失败形态（AI 托管在别人机器上）。
        let stateText = ''
        try {
          stateText = await readFile(statePath, 'utf8')
        } catch {
          throw new Error(
            `读不到战况文件：${statePath}\n` +
              `请先在游戏里开局（进入对局），并确认游戏目录配置正确。` +
              `当前生效的游戏目录：${gameDirOf()}（来源：${gameDirSource()}）`,
          )
        }
        const st = parseState(stateText)

        // 半截 state.txt：缺 tick / modver / sync 任意一条，就说明这一份正在被整篇重写。
        //
        // 这一步必须**在 canCommand 之前**并且单独报出来：半截文件里「aip= 那一行还没写出来」
        // 和「大厅没设接管」在文本上完全一样，靠 canCommand 一个 false 说不出区别，
        // 而玩家的正确动作也完全不同 —— 前者是「等 5 秒重试」，后者是「去大厅设接管」。
        if (!st.complete) {
          throw new Error(
            `state.txt 这一份没读全（缺 ${st.completeMissing.join(' / ')} 行）—— 模组正在整篇重写它，` +
              `读到的不是完整快照。\n` +
              `这不是「不能指挥」，是「这次读的是半截」：等一拍（约 5 秒）再调一次 feiyu_mission。\n` +
              `（文件：${statePath}；aip=${String(st.raw.aip || '（没有这一行）').trim()}）`,
          )
        }

        // 硬性前置：本机到底能不能指挥。判据是 canCommand（见 parseState），
        // ★★ 2026-12-03 真机联机：canCommand=true 只说明「本机能指挥它自己的锚点」，
        // 聚说不了「能指挥你要那个玩家」。那一局：锚点 p3、要指挥 p4，
        // canCommand=true 放行了 mission，而日志里 p4 一直是 MI skip（无句柄），一个字都没到达。
        //
        // 所以在硬闸之后再加一道「锚点对比」：要指挥的人不包含锚点时，
        // 不报错（因为那可能真的能跑），但必须明说「这些槽位不一定能被应用」，
        // 并告诉调用方怎么自己验（grep MI skip）。
        if (!st.canCommand) {
          throw new Error(
            `无法指挥：${st.aiHostWarning || '本机无法指挥这个 AI'}\n` +
              `（state.txt: aip=${String(st.raw.aip || '').trim()} | sync=${String(st.raw.sync || '').trim()}）`,
          )
        }

        // ---- 锚点对比：这一段是上面那个假绿灯的直接解法 ----
        const anchor = st.anchorPlayer
        const notAnchor = players.filter((p) => anchor !== null && p !== anchor)
        const anchorWarning =
          anchor !== null && !players.includes(anchor)
            ? `⚠️ 本机的模组锚点是 **p${anchor}**，而你要指挥的是 ${players.map((p) => 'p' + p).join(' / ')}。` +
              `\n   锚点是「本机真正拿到句柄、每拍在应用意图」的那个 AI，它不一定等于你选的。` +
              `\n   判据：看 scarlog 里有没有 \`MI APPLIED p${players[0]}\`。` +
              `\n   只要出现 \`MI skip p${players[0]} (no AIPlayer handle)\`，就是本机碰不到它，` +
              `写下去的意图一个字都不会生效。` +
              (notAnchor.length ? `\n   可以改成 players:[${anchor}]（本机能指挥的那个），但那不一定是大厅设的接管槽。` : '')
            : null

        const matchId = args.matchId || `m${Date.now()}`

        // ---- 战法：显式给了就用，否则从战法库**检索**本局最相关的若干条 ----
        //
        // 设计口径（feiyu-commander 技能）：每局取 5~8 条，不是整库灌进去。
        // 检索依据是本局的文明 / 时代 / alerts（当作 situation）/ 角色。
        let doctrine = args.doctrine
        let doctrineSource = '调用方传入'
        let doctrineCount = null
        let doctrinePicked = null
        // 本局情境（deriveSituations 的结果）。不论战法是不是调用方手写的都算一遍：
        // doctrine.json 要记下「这一局当时是什么局势」，那是复盘时最缺的一半。
        let doctrineSituation = deriveSituations(st, players[0])
        if (!doctrine) {
          // 用 readDoctrineLib：要区分「库是空的」和「库读坏了」—— 后者必须说出来。
          const lib = await readDoctrineLib(doctrineLibOf())
          const lessons = lib.lessons
          // 本局上下文：受控 AI 的文明、时代、当前警报
          const ours = st.players.find((x) => x.player === players[0]) || st.ours || null
          const phase = ours && Number(ours.age) >= 4 ? 'late' : ours && Number(ours.age) >= 2 ? 'feudal' : 'opening'
          // 情境推导已抽成顶层函数 deriveSituations（feiyu_doctrine 用同一套口径）。
          // 传 players[0] 保持旧行为：受控的那个 AI 才是本局视角，镜像局里
          // 不能退化成 st.ours（那是锚点玩家的 ours，可能不是被你指挥的那个）。
          const derived = doctrineSituation
          const ctx = {
            civ: ours ? String(ours.civ || '') : '',
            phase,
            situation: derived,
            role: ['arbiter', 'war', 'dev', 'audit'],
          }
          // 起手包只取 12 条（旧上限），不再像以前那样放宽到 24 条。
          // 理由：现在有 feiyu_doctrine 可以**随时**按当前战况重查（默认 8 条、上限 20），
          // 开局注入的这批不需要覆盖所有可能 —— 覆盖多了反而摊薄参谋的注意力，
          // 而一局 45 分钟，开局那批到中后期本来就未必还对。真正该做的是打的过程中查。
          // ★ 2026-12-03: 库坏掉时不能渲染成「战法库为空：按基本常识打」—— 那会让
          // 指挥官以为这个人没攒过战法，于是照着常识打完整局，而真相是库被改坏、
          // 该先去修；本局结束再往坏库上写，损失还会翻一倍。
          doctrine = lib.error
            ? `（${lib.error} —— 这一局只能按基本常识打。` +
              `**先把 ${doctrineLibOf()} 修好**（多半是 JSON 坏了：尾逗号 / 引号 / 编码），` +
              `否则本局结束提炼出来的战法也写不进去。）`
            : renderDoctrine(lessons, 6000, { ctx, maxLessons: 12 })
          const chosen = lessons.length ? selectDoctrine(lessons, ctx).slice(0, 12) : []
          doctrinePicked = chosen.map((x) => `${x.id}(${x.score.toFixed(1)})`)
          // 给被选中的条目记一笔 hits。
          //
          // 为什么需要：战法库只进不出（59 条，注入位 12），可支线明确说过
          // 「不能替你判断哪条该退休」。那就别用判断 —— 用数据：一条战法被选中过
          // 几次、被选中之后那局赢了没有。跑十几局之后，「从来没被选中过」的条目
          // 自然浮出来，淘汰就有了依据而不是口味。
          //
          // 只在 feiyu_mission 里记（每局一次），不在 feiyu_doctrine 里记 ——
          // 后者每轮都可能被调，写盘次数会失控。而且「被开局起手包选中」
          // 本身就是最干净的信号。
          //
          // 整段 worst-case 静默：计数失败绝不能影响开局。
          try {
            const libPath = doctrineLibOf()
            const preText = await readFile(libPath, 'utf8')
            const rawLib = JSON.parse(preText)
            if (Array.isArray(rawLib.lessons) && chosen.length > 0) {
              const hitIds = new Set(chosen.map((x) => String(x.id)))
              let touched = 0
              for (const l of rawLib.lessons) {
                if (hitIds.has(String(l.id))) {
                  l.hits = (Number(l.hits) || 0) + 1
                  l.lastHitMatch = matchId
                  touched++
                }
              }
              if (touched > 0) {
                await backupDoctrineLib(preText)
                await writeFile(libPath, JSON.stringify(rawLib, null, 2), 'utf8')
              }
            }
          } catch {
            /* 计数是锦上添花，不能拖累开局 */
          }
          doctrineSource = lib.error
            ? lib.error
            : lessons.length
              ? `战法库检索（库 ${lessons.length} 条 → 按 ${ctx.civ || 'any'}/${phase}/${derived.join(',') || '无情境'} 选了 ${doctrinePicked.length} 条）`
              : '战法库为空（文件不存在，从没攒过战法）'
          doctrineCount = lessons.length
        }

        // ---- 为每个槽位种一份初始意图 ----
        const seedBase = [
          `# ${matchId}: seeded by feiyu_mission; the arbiter takes over from here.`,
          'ai_intent_enable=1',
          'ai_gather_food=0.45',
          'ai_gather_wood=0.34',
          'ai_gather_gold=0.20',
          'ai_gather_stone=0.01',
          'ai_pose=economy',
          'ai_pose_weight=0.85',
          'ai_target_kind=none',
        ]
        // ---- 播种初始意图：**绝不覆盖仲裁者已经写下的真决策** ----
        //
        // 实测事故（2026-11-29）：重跑一次 feiyu_mission 会把所有 strategy_pN.txt
        // 重置成默认种子，把指挥官 tick=24 的裁决整个抹掉，两台 AI 在 economy 下
        // 空转 7 个 tick（p1 金囤到 220、p5 木囤到 291，兵却是 0）。
        //
        // 种子只在「文件不存在」或「文件里还只是种子/已被禁用」时才写。
        // 判据：文件头第一行以 '# <matchId>: seeded by feiyu_mission' 开头 = 种子；
        // 或者 ai_intent_enable=0 = 被禁用。其余情况一律视为仲裁者的工作成果，跳过。
        //
        // ★ 2026-12-03: 「文件不存在」只认 ENOENT，读失败不是不存在。
        //
        // 这里原来只有一个 `catch { existing = null }`，而 null 同时代表两件相反的事：
        // 文件真的没有（该播种的干净状态），和文件在、这次没读到（EBUSY / EACCES /
        // 杀软瞬时锁文件 / 半截 IO）。后者被当成空白就整份覆盖回种子 —— 而那份文件里
        // 正是仲裁者这一局在用的裁决。2026-11-29 那次「重跑 feiyu_mission 把 tick=24
        // 的裁决抹回 economy、两台 AI 空转 7 拍」就是它。
        // 取舍：读不到的时候分不清里面是不是种子，所以这一步选「什么都不写」——
        // 少播一次种最多是这一局起步慢一拍，覆盖一次就是那一局的数据没了。
        const seeded = []
        const preserved = []
        const unreadable = []
        for (const sp of strategyPaths) {
          let existing = null
          try {
            existing = await readFile(sp, 'utf8')
          } catch (e) {
            if (e && e.code === 'ENOENT') {
              existing = null // 只有 ENOENT 才是「不存在」，也才是「空白」的本义
            } else {
              unreadable.push(sp)
              continue // 文件在、但这次没读到：一个字节都不动
            }
          }
          // 判据里要容得下 UTF-8 BOM：有些写入路径（Windows PowerShell 的
          // Set-Content -Encoding UTF8、部分编辑器的"带 BOM"保存）会在文件头塞一个
          // \uFEFF，那样 ^# 就匹配不上，整段判定失效。实测踩过。
          const isSeed = existing !== null && /^\uFEFF?#\s*\S+:\s*seeded by feiyu_mission/m.test(existing)
          const isDisabled = existing !== null && /^\uFEFF?ai_intent_enable=0\s*$/m.test(existing)
          // isBlank 里的 `existing === null` 现在**只剩 ENOENT** 一种可能（见上）：
          // 读到内容的一律走 isSeed / isDisabled / preserved 三条，不会再掉进「空白」。
          const isBlank = existing === null || existing.trim() === ''
          if (isBlank || isSeed || isDisabled) {
            await writeFile(sp, seedBase.join('\n') + '\n', 'utf8')
            seeded.push(sp)
          } else {
            // 已经有仲裁者的真决策：保留，一个字节都不动。
            preserved.push(sp)
          }
        }

        // ---- 把没被要求指挥的槽位置为禁用 ----
        //
        // 意图文件不会自己消失：上一局留下的 strategy_p1.txt 只要还写着
        // ai_intent_enable=1，这一局就会被继续执行。实测踩过——15:51 的残留文件一直
        // 在指挥敌方 p1，而参谋团完全不知道。模组侧的门控是「本机能拿到 AI 句柄就允许」，
        // 而一台机器模拟对局里所有 AI，所以残留文件的危害是直接的。
        //
        // 这里主动收口：本次没点名的槽位一律写 enabled=0（保留文件，只是关掉），
        // 这样「自己打自己」仍然正常（两个都点名），而换局残留不会误伤。
        // ★ 2026-12-03: 这个作用域从来没有 `warnings`。
        //
        // 修 P6 时直接写了 warnings.push(...)，而 ESM 严格模式下那是 ReferenceError。
        // 结果「残留文件清理不了」从一个静默失败变成了整次 feiyu_mission
        // 直接返回 {ok:false, error:'warnings is not defined'}。
        //
        // 本意是「失败要出声」，结果把整个开局打掉了 —— 比原来的静默更糟。
        // （全文件另一处 const warnings = [] 在 3122 行，那是 feiyu_intent 的，照不到这里。）
        const warnings = []
        const disabled = []
        for (let p = 1; p <= 8; p++) {
          if (players.includes(p)) continue
          const fp = path.join(gameDirOf(), `strategy_p${p}.txt`)
          // ★ 2026-12-03: read-failure and write-failure are NOT the same thing.
          //
          // This was one try/catch around both, commented 'file absent is the cleanest
          // state'. Absent IS clean. But a WRITE failure means the leftover file is still
          // enabled and will keep driving an AI this mission does not own -- and the
          // catch swallowed it, so disabledSlots did not list it and nothing said a word.
          // That is the exact failure this loop exists to prevent.
          let old = null
          try {
            old = await readFile(fp, 'utf8')
          } catch (e) {
            if (e && e.code === 'ENOENT') continue // really absent -- clean
            warnings.push(
              `读不到 strategy_p${p}.txt（${String(e?.message ?? e)}）—— 无法确定它是不是残留启用着。`,
            )
            continue
          }
          if (!/^\uFEFF?ai_intent_enable=1/m.test(old)) continue
          const off = old.replace(/^ai_intent_enable=.*$/m, 'ai_intent_enable=0')
          try {
            await writeFile(fp, off, 'utf8')
            disabled.push(p)
          } catch (e) {
            warnings.push(
              `strategy_p${p}.txt 残留启用着但写不进去（${String(e?.message ?? e)}）—— ` +
                `这个槽位这一局可能仍在被指挥，而 disabledSlots 里不会有它。`,
            )
          }
        }

        // ---- 编制手册：只建一次会话，之后用 send_message 复用 ----
        //
        // ⚠️ 这里**故意不生成 workflow 脚本**。workflow 的 agent() 每次调用都会新建一个
        // 子代理，脚本写成「每轮 × 每席」就会在一局里开几十个一次性会话（实测：4 分钟
        // 开了 36 个 10 KB 的会话），既违背设计也烧 token。
        //
        // 设计要的是常驻编制：每阵营 1 个阵营指挥官（仲裁者），其下 3 个参谋，
        // 全程复用同一批会话，用 send_message 催，直到分出胜负。
        // ---- 编制单位是「阵营」，不是「单个 AI」----
        //
        // 实测教训（2026-11-29 用户指出）：一个阵营里有多个 AI 时，**一个阵营配一套
        // 参谋团**，由这套参谋读整个阵营、分别输出每个 AI 的指令；而不是「每个 AI 配
        // 一套参谋」。4 个 AI 各配 3 个参谋 = 4 指挥官 + 12 参谋 = 16 个代理，而它们的
        // 信息量约等于 2 套 —— 按 AI 拆纯属浪费，且并发池会被打满。
        //
        // 阵营判定：state.txt 的 relation 是相对锚点玩家的 —— ours=本队、ally*=本队、
        // enemy*=另一队。所以按 relation 分两队即可（AoE4 小规模战斗就是两边）。
        const teamOf = (pl) => (/^(ours|ally)/.test(String(pl.relation || '')) ? 'A' : 'B')
        const teams = new Map()
        for (const p of players) {
          const pl = st.players.find((x) => x.player === p)
          const t = pl ? teamOf(pl) : 'A'
          if (!teams.has(t)) teams.set(t, [])
          teams.get(t).push(p)
        }
        const teamList = [...teams.entries()].map(([key, list]) => ({ key, players: list }))
        const teamLabel = (t) => `${t.players.map((p) => `p${p}`).join(' + ')}`

        const staffBrief = (team) => {
          const mine = team.players
          const otherPlayers = players.filter((x) => !mine.includes(x))
          const myFiles = mine.map((p) => strategyPathFor(p)).join(' 、 ')
          const otherFiles = otherPlayers.map((p) => `strategy_p${p}.txt`).join(' 、 ') || '（无）'
          return [
            `**开工第一件事：调 skill({ name: 'feiyu-commander' }) 加载技能手册。**`,
            `里面有你不知道的动词和陷阱 —— 不加载你只会用 move，而 move 不接战。`,
            `你是「队伍${team.key} 阵营指挥官」——本局 **只有 ${teamLabel(team)}** 归你管，你是它们唯一有写权限的角色（仲裁者）。`,
            ``,
            `## ⛔ 第一条铁律：阵营隔离（违反就是灾难）`,
            otherPlayers.length
              ? `另一支队伍（${otherPlayers.map((p) => `p${p}`).join(' + ')}）由**另一个指挥官**负责，不是你的。`
              : `本局你是唯一受控的阵营，不存在越界问题 —— 但仍然只写自己的文件。`,
            `  · 你负责 write ${mine.length} 个文件：${myFiles}`,
            `  · 绝对不要读写或修改 ${otherFiles}`,
            `  · 绝对不要给另一支队伍派代理、下指令、传话`,
            `  · state.txt 里对方那几行对你是**敌情**，不是你的施政对象`,
            `  · 参谋若建议「顺手把对面也调一下」——否决它，那是越权`,
            `为什么这么严：对面那个 AI 背后是另一个指挥官在下一盘棋。你改它的文件，等于一只手在跟另一只手打架，两边都会崩。`,
            ``,
            `## 你的编制：一个阵营配一套参谋，不是每个 AI 一套`,
            `先用 subagent 建 **3 个**参谋，各建一次。**每个参谋读整个阵营（${teamLabel(team)}），`,
            `然后分别输出阵营内每个 AI 的指令** —— 不要按 AI 拆参谋。`,
            `  · 作战参谋：看 ${teamLabel(team)} 各自的军队在哪、敌方构成如何 → 分别给出各自该打哪、该不该推进。`,
            `  · 发展参谋：看 ${teamLabel(team)} 的资源差异 → 分别给出**各自的**采集配比（四资源权重和=1.00，单一资源≤0.45）。`,
            `  · 督察：看整个阵营，报系统性异常（哪个 AI 卡人口、长时间无动作、资源畸形、alerts）。只报不改。`,
            mine.length > 1
              ? `⚠️ 你的阵营有 ${mine.length} 个 AI 且文明可能不同（${mine.map((p) => { const pl = st.players.find((x) => x.player === p); return pl ? `p${p}=${pl.civ}` : `p${p}`; }).join('，')}）—— 所以配比和姿态**可以不一样**，但都由你一个仲裁者拍板。`
              : ``,
            ``,
            `【派参谋时必须交代的两条，否则必死锁】`,
            `1. 每个参谋一开始就要调 **feiyu_goal**，参数`,
            `   {"action":"create","objective":"持续指挥 ${teamLabel(team)} 直到 ${statePath} 的 matchOver != unknown","maxGoalRounds":200}`,
            `   有 goal 它才会自转；没 goal 的参谋跑完一轮就变 inactive，你等它回消息 = 死锁。`,
            `   ⚠️ 别用系统自带的 create_goal（对子代理永久禁用），必须用 feiyu_goal。`,
            `   ⚠️ **你自己（指挥官）不要开 goal。** 你由 lead 用 send_message 驱动 ——`,
            `     开 goal 会让你在已经交完一轮之后继续自转，凭空多跑好几轮（实测就是这样：`,
            `     一个指挥官开了、一个没开，开着的那个明显更费）。`,
            `     **参谋必须开，指挥官不要开。** 分工是：lead 驱动指挥官，指挥官驱动参谋。`,
            `2. **你的 goal 是「监控并预警」，不是「每轮分析」。**`,
            `   无事时：wait 得更久（60~120 秒），只做最便宜的检查（alerts / 几个关键数字）；`,
            `   有事时：才完整分析一次，发一行建议。`,
            `   **不要为了"保持活跃"而发无信息量的消息** —— 那是在烧 token 买心安。`,
            `   但也别彻底静默：每 60 秒至少发一行 \`tick=N <角色>: 无变化\`，`,
            `   因为无声和死掉在外观上无法区分。`,
            `   参谋**不许再派下级代理**（指挥链只有一层：你 → 参谋）。`,
            `之后只在需要时 send_message 催它们，**不要再新建 subagent**。`,
            ``,
            `## ★★ 指挥通道：只有一条（本局最重要的结构，务必理解）`,
            ``,
            `**` + `feiyu_intent` + `** —— 改宏观意图：姿态 / 采集配比 / 目标 / 建造倍数。`,
            `  模组每 1 拍重载一次（1 拍 = 5 秒，单人默认；多人 2 拍 = 10 秒），所以从写完到兵真的变向，中间约 5~10 秒。`,
            `  用途：换打法、调经济、选长期目标、**下达运动与攻击任务**。`,
            ``,
            `  它落到引擎的 Encounter 上 —— 那是 AI 自己的任务系统，所以不会被夺回：`,
            `  · targetKind=point + targetPlan=Move    → 走去某个坐标`,
            `  · targetKind=point + targetPlan=Attack  → 打某个点周围`,
            `  · enemy_army / enemy_tc / enemy_building / enemy_king + Attack → 打某个目标`,
            `  · targetKind=none                       → 解除任务`,
            `  撤兵 = point + Defend 到后方坐标；守线 = point + Defend + leash 小一点。`,
            ``,
            `  ⚠️ 坐标口径只有一个：ai_target_x/z 是**相对该 AI 自己 TC 的偏移**，不是绝对世界坐标。`,
            `     feiyu_status 的 unitsByPlayer / army 行给的是**绝对世界坐标**，直接拿来填会指错地方。`,
            ``,
            `⚠️ 曾经还有一条按粒度分的第二通道（能点名具体编队、9 个动词）。2026-12-01 实测证明`,
            `   它压不过内置 AI 自己的 Encounter 重新分派，模组侧已整条移除。`,
            `   **不要再提它，也不要再说「细路径」这个词 —— 所有指挥都走 feiyu_intent。**`,
            ``,
            `**预判三件套（详见 skill 手册 §7.1「指挥通道与预判」）**：`,
            `  · feiyu_status 的 armyTrend —— 敌军速度 / 到我方 TC 的预计秒数 / 每分钟产能变化。`,
            `    null 都带理由字段（velocityReason / etaReason），别把 null 当 0。`,
            `  · feiyu_intent 的 leadSeconds —— 按速度把 point 目标往前推，用来**设伏**，`,
            `    不是追人（追会震荡：实测每 35 秒改坐标、5 分钟没接上）。上限 60 秒。`,
            `  · 意图文件的 ai_stage_* —— 一次排好时间线（at 是**模拟 tick**，不是「拍」，上限 8 段），`,
            `    过期阶段会立即应用并打 EXPIRED，不静默丢弃。要手写进 strategy_pN.txt（工具不带这参数）。`,
            ``,
            `### 规则一：「先做后改」是合法操作`,
            ``,
            `看到骑兵包抄过来 → **立刻 feiyu_intent 下 point + Defend 撤兵**（坐标填后方），不用等参谋说话。`,
            `等参谋回来再说「这一撤对不对、要不要转向」。`,
            `**反射不等斟酌；斟酌可以推翻反射。**`,
            ``,
            `反过来也成立：参谋说「该撤」，你自己看 state 觉得能打 —— 以你自己的判断为准，`,
            `但要在 ARBITER 行里写明你否决了谁、为什么。**否决要有理由，不能沉默。**`,
            ``,
            `### 规则二：参谋只出主意，一个字都不许写进游戏`,
            ``,
            `参谋的产出永远是**给你的一行话**，不是文件、不是意图、不是命令。`,
            `意图和编队命令**只有你能下**。这是为了不让两条手同时改同一份文件互相打架`,
            `（实测：两个指挥官各自手搓同一批 id，撞了 8 个）。`,
            ``,
            `## 每轮怎么做（事件驱动，不要每轮都催人）`,
            ``,
            `**先算一笔账**：一局 45 分钟 ≈ 180 轮。如果每轮都催 3 个参谋，`,
            `就是 720 次 agent 调用 —— 实测那局烧了 44 元。而其中有价值的改动可能不到 20 次。`,
            `**成本几乎全部来自"没事也跑一遍"。**`,
            ``,
            `所以每轮这样走：`,
            `1. **先自己读 ${statePath}**（这一步最便宜，永远做，不打扰任何人）`,
            `2. **判断要不要惊动参谋**，只有这几种情况才 send_message：`,
            `   · alerts 变了（多了或少了）`,
            `   · 你的判断和上一轮明显不同（要换姿态 / 换目标 / 大改配比）`,
            `   · 例行复核：每 6 轮做一次（不是每轮）`,
            `   **其余轮次：自己拍板，一句话写下理由，不催参谋。**`,
            `3. **紧急动作 → 立刻 feiyu_intent 下 point**（撤兵 / 守点 / 打某个坐标，1 拍 ≈ 5 秒生效，别等）`,
            `4. **宏观调整 → 同一个 feiyu_intent**（约 1 拍 = 5 秒生效）：`,
            `   feiyu_intent({ player: N, pose: '...', poseWeight: 0.85,`,
            `                  gather: { food, wood, gold, stone }, targetKind: '...',`,
            `                  build: { production: 1.3 }, reason: '一句话理由' })`,
            `   它会校验权重和、姿态名、目标类型、建造类别，把写错的拦下来 —— 手写时这些错是静默的，`,
            `   而且一个错要等下一轮（约 5 秒）才能修正。`,
            `   一次要写多个阵营就传 players: [N, M]。`,
            `5. 回一行：ARBITER team${team.key} tick=N  ${mine.map((p) => `p${p}={pose,gather}`).join('  ')}`,
            `6. 不要傻等：wait_agent 带 30~60 秒超时，超时就自己读 ${statePath} 主动下指令`,
            `7. **想不出办法时查战法库**：feiyu_doctrine() 按当前战况检索几 条；`,
            `   你自己的判断比插件更准时，传 situation:['你看到的局势']，`,
            `   完全没见过的情况用 keyword:'关键词'。每 5 轮至少查一次。`,
            `## ★★★ 你现在有「移动」这个动词了（本局新增，务必用）`,
            `意图文件里可以下达运动指令，模组会把它变成一个 Encounter（AI 自己的任务系统，不会被 AI 抢回控制权）：`,
            `   ai_target_kind=point           ← 走到指定坐标，不再猜`,
            `   ai_target_x=120                ← 相对【本阵营这个 AI 自己的城镇中心】的偏移`,
            `   ai_target_z=-80`,
            `   ai_target_plan=Move            ← Move | Defend | Attack | TownLife | DoNothing`,
            `   ai_target_leash=80             ← 脱离距离：走多远就放弃回家`,
            `   ai_target_range=30             ← 交战距离：Attack 计划必须非零`,
            `用法要点：`,
            `· **召回军队** = ai_target_kind=point，坐标填后方（比如 x=0 z=0 回基地），plan=Defend`,
            `· **占位守线** = point + plan=Defend + leash 小一点（60~80），它就守在那一带`,
            `· **集火某个点** = point + plan=Attack + range 30，打它周围的敌人`,
            `· **解除任务** = ai_target_kind=none（模组会 Encounter_Stop 掉当前任务）`,
            `· 只有目标坐标/计划/leash 变化时才会重建 Encounter，写原地不动不会每轮重派`,
            `· 这会接管该 AI 全部军事小队（unit_* 非村民），所以**派出去前想清楚**：`,
            `  它不会自己回来，除非你再下一次 point 指令或写 none`,
            `· 日志确认：scarlog 里会打 \`[AI] TGT pN -> ... squads=14 plan=Move leash=80 at=940,-213\``,
            `  —— squads 是挂上去的小队数，0 就说明它根本没兵`,
            `⚠️ 这一条是本局最痛的缺口：以前派出去的部队**召不回来**（姿态对军位只是弱耦合）。`,
            `   现在有了 point，你就能真正做到「退守」「守住这个点」「去打那个坐标」。`,
            ``,
            `## 决策铁律`,
            `· ai_pose 只能用这些精确名：age_up / capture_point / combat / defense / economy / offense / ranged / religion / siege / upgrade / wall`,
            `· ai_target_kind 只能用这些：none（解除）/ point（去坐标）/ enemy_tc / enemy_army / enemy_landmark / enemy_building / **enemy_king**（斩首，2026-11-30 新增）`,
            `  ⇒ enemy_king 是弑君局的胜负手：拆 55 栋房子 vs 杀 1 个 200 血的单位，差一个数量级。`,
            `  ⇒ 但**必须先看 state.txt 的 enemyKing= 行**：not-visible 就打不着；distToOurTC 太远而兵力不足就是送兵。`,
            `  ⇒ 前提：我方 mil ≥ 敌方 mil × 1.3，且军队已集结。不满足就攒兵，别赌。详见战法库的斩首条目。`,
            `  ⇒ 用 enemy_king 时 ai_target_leash 必须 ≥ 到国王距离 ×1.5，否则部队会在途中犹豫/被拽回。`,
            `  ⇒ ⚠️ 任何非 none 的目标都会接管该 AI 的全部军事小队；斩完或放弃后记得写回 none。`,
            `· **所有指挥都走 feiyu_intent** —— 姿态、配比、目标（含 point 运动）都在这一份里，它接管该 AI 的全部军事编队。`
      + `  没有第二种写法。`,
            `  ⇒ ⚠️ ai_target_x/z 是**相对自己 TC 的偏移**；feiyu_status 的 unitsByPlayer / army 行是**绝对世界坐标**。混用会让兵跑到地图角落。`,
            `  ⇒ ⚠️ 撤兵 / 守点 / 打某个坐标，都是 point + plan（Move / Defend / Attack）；解除写 none。`,
            `· 想让 AI 多造兵营 / 少造塔 / 优先升科技 —— 用 build（ai_build_popcap/production/defensive/upgrade），`,
            `  这是**唯一**能触达建造逻辑的旋钮：姿态决定打法、配比决定采什么，都管不到造什么。`,
            `  值 1.2~1.5 就够明显；超过 3 会让 AI 疯狂堆一类而全线停摆。`,
            `· ⚠️ 战力判据**不要只信 strength=**：实测 2026-11-29 它在 15 tick 内从 0.67 跳到 0.20 再跳到 0.26，而兵数/血量/编成几乎没动 —— 它是个不稳定的信号，可以看一眼，不能当决策理由。`,
            `  改用**可审计的物理量**：① combatHp 比（= armyHp 减去工人象等经济单位，feiyu_status 直接给）② 双方估算 DPS 比 ③ 互歼所需 tick。`,
            `  范本：「我们 5.2 tick 全歼他们、他们要 15.6 tick 杀光我们，花 2500/8040 血换掉 5090」—— 这种账复盘时能被人审；「strength 是 0.84」不能。`,
            `  旧的粗门槛仍可当**兜底**（没有任何其它数据时再用）：strength < 0.35 只能 defense 或 target=none；0.35~0.6 守势攒兵；> 0.6 才考虑 offense。`,
            `· 没有兵就不要喊 offense —— 会让 AI 空转`,
            `· 不要每轮都改：改一次让它跑几轮再看效果`,
            `· matchOver 不再是 unknown 就停手：让每个参谋调 feiyu_goal(action=complete) 停掉自转，`,
            `  再回一句「本局结束：<结果>」。`,
            `  ⚠️ **你自己不用调 complete** —— 指挥官本来就没开 goal（开了反而是 bug，见上面那条）。`,
            `· 想不出办法时调 feiyu_doctrine（无参数）——它会按当前战况从战法库检索 5~8 条。`,
            `  你自己的判断比插件更准时，传 situation:['你说的局势']，或在完全没见过的情况用 keyword:'关键词'。`,
            `  每 5 轮至少查一次；局势明显变化时立刻查。`,
            ``,
            `## 战法`,
            doctrine,
          ]
            .filter((x) => x !== '')
            .join('\n')
        }
        const strategyPathFor = (p) => path.join(gameDirOf(), `strategy_p${p}.txt`)

        const playbook = [
          depthWarning ? depthWarning + '\n' : '',
          // ★★★ 2026-12-03: 多人局的第一句话，必须在所有 target 教程之前。
          //
          // 这个 playbook 下面用整整 20 行教指挥官怎么用 ai_target_，
          // 而多人局里那一整组字段会被 feiyu_intent 直接拒收（ok:false, wrote:[]）。
          //
          // 代价已经量过：2026-12-03 压测里一个指挥官照着下段行事，
          // 认真分析了对面的经济、写了 4 次意图，一个字节都没到达。
          st.multiplayer
            ? [
                '⚠️⚠️⚠️ 本局是【多人局】—— 你只有两个动词：pose 和 gather',
                '',
                '本文件下面有一整节「你现在有移动这个动词了」和「决策铁律」，',
                '里面关于 ai_target_* 的内容在多人局【全部不适用】。不要试。',
                '',
                'feiyu_intent 带 targetKind / targetX / targetZ / targetPlan / targetLeash / targetRange',
                '任一项，在多人局都会返回 ok:false + wrote:[]，一个字都不写。',
                '同理：build 和 abilities 也拒收。',
                '',
                '原因：它们落到 Lua 层对象（Encounter / 评分表），不参与锁步复制——',
                '只有托管那个 AI 的机器执行得了，对端不行，部队一动两端就分叉。',
                '',
                '**所以你能做的只有：**',
                '  · pose   —— 定战略方向（进攻 / 防守 / 爬时代 / 造远程兵 / 攻城 / 造墙）',
                '  · gather —— 定四资源配比',
                '',
                '部队由 AI 自己攒、自己找目标打。你是总参谋长，不是操作手。',
                '',
                '判断一个姿态有没有生效，看「产出端」——comp 兵种构成、资源流向、mil 增长；',
                '绝不能看「位置端」（distHome / distEnemy）——无 target 时位置的主导权不在 pose 手里。',
                '',
              ].join('\n')
            : '',
          `【本局已接管：${matchId}】`,
          ``,
          `受控 AI（引擎编号）：${players.join(', ')}`,
          `分成 ${teamList.length} 个阵营：${teamList.map((t) => `队伍${t.key}=[${t.players.join(',')}]`).join(' ｜ ')}`,
          `意图文件：${strategyPaths.join(' 、 ')}`,
          `战况文件：${statePath}（模组每 5 秒覆盖重写，永远最新）`,
          `本机能否指挥：${String(st.raw.aip || '').trim() || '未知'}（ok = 能）`,
          ``,
          `## 架设编制（现在做一次，之后不要再新建）`,
          `**一个阵营配一套参谋团** —— 不是每个 AI 一套。用 subagent 建 **${teamList.length} 个**「阵营指挥官」，`,
          `每个负责该阵营里**全部** AI 的意图文件。把对应 brief 原样交给它。`,
          ``,
          `为什么按阵营而不是按 AI：同阵营的多个 AI 面对的是同一张地图、同一个对手、高度相似的经济，`,
          `一套参谋读全阵营后分别输出每个 AI 的指令即可。按 AI 拆会把并发池打满，而信息量并不增加。`,
          ``,
          ...teamList.map((t) => `=== 队伍${t.key} 指挥官 brief（负责 ${teamLabel(t)}）===\n${staffBrief(t)}\n`),
          `## 之后怎么盯`,
          `每 ~30 秒用 send_message 催每个阵营指挥官一次：「打一回合」。`,
          `不要自己写意图文件（那是仲裁者的活），也不要每轮新建 subagent。`,
          `用 feiyu_status 跟踪；matchOver 不再是 unknown 就收尾：`,
          `  ① 让各阵营的**参谋**调 feiyu_goal(action=complete) 停掉自转`,
          `     （指挥官自己没有 goal，不用调；万一有人开了，让它 complete 掉正好清理）`,
          `  ② **最省事的是你自己一发关灯**：`,
          `     feiyu_goal({ action:'complete', target:'<该阵营指挥官的名字>', all:true })`,
          `     —— 一次把它和它所有参谋的 goal 全关掉。`,
          `     为什么推荐这个：分出胜负的那一刻，参谋多半正睡在 wait_agent 里，`,
          `     它们要等下一轮醒过来读 state.txt 才知道结束 —— 那几轮是白烧的`,
          `     （实测 2026-11-30：分出胜负后 8 个 agent 各自又空转了好几轮）。`,
          `     你这边一发现 matchOver 变了就立刻扫一遍，比等它们自己醒快得多。`,
          `  ③ 用 feiyu_curate 汇总（战报通常已自动归档）。`,
        ]
          .filter((x) => x !== '')
          .join('\n')

        // ---- 把「本局注入了哪几条战法」落盘 ----
        // 一局可能打 45 分钟，事后问「开局为什么这么打」时必须能查到当时注入的那批；
        // 提示词里的 doctrine 早就被后续轮次覆写了，只有文件留得住。
        // 落盘失败绝不能影响开局（战报目录可能不可写、或正被别的进程占着）。
        // ★ 2026-12-03: 失败路径要出声，不能空 catch 静默放过。
        //
        // 这段从前是 try + 空 catch（落盘失败不影响任务）。问题在于事后复盘时
        // feiyu-reports/<matchId>/doctrine.json 不在，「开局注入了哪几条、库有多少条」
        // 这条链路就从证据里消失，而没人知道是「没写」还是「本来就没注入」。
        // 所以：仍然不影响本局（不 throw），但至少 console.warn 一行，写明路径与错误。
        const doctrineJsonDir = path.join(reportsDirOf(), matchId)
        const doctrineJsonPath = path.join(doctrineJsonDir, 'doctrine.json')
        try {
          await mkdir(doctrineJsonDir, { recursive: true })
          await writeFile(
            doctrineJsonPath,
            JSON.stringify(
              {
                matchId,
                situation: doctrineSituation,
                source: doctrineSource,
                picked: doctrinePicked || [],
                library: doctrineCount,
              },
              null,
              2,
            ),
            'utf8',
          )
        } catch (e) {
          console.warn(
            `[feiyu] doctrine.json 落盘失败（不影响本局）：${doctrineJsonPath} —— ` +
              `${String(e?.message ?? e)}。复盘时查不到这局开局注入的战法，` +
              `这一条不要当成「本来就没注入」。`,
          )
        }

        return {
          ok: true,
          mode: 'playbook',
          matchId,
          players,
          strategyPaths,
          statePath,
          doctrineSource,
          doctrineCount,
          disabledSlots: disabled,
          // ★ 2026-12-03: 锚点不等于你选的人。有差异就在这里说出来。
          //
          // 真机联机那一局：锚点 p3、要指挥 p4。canCommand=true 放行了本次调用，
          // 而 p4 在日志里一直是 MI skip（无句柄）—— 意图一个字都没到达。
          anchorPlayer: anchor,
          anchorWarning,
          // ★ 2026-12-03: 这三个清单要**一起**看，才说得清这一轮播种到底动了什么。
          //
          // 以前只有 preserved 的计数：seeded 这个数组建了、填过，却从未出现在返回体里。
          // 于是一局中途重跑 feiyu_mission 之后，调用方看不出哪个槽位被重新播种了 ——
          // 「我那份裁决还在不在」只能靠回读文件猜，而覆盖一旦发生就已经晚了。
          // 三个清单与 strategyPaths 互补：被保留的那份可以反解出来
          // （strategyPaths − seeded − unreadable）。
          seeded,
          preservedSlots: preserved.length,
          // 读不到、但（非 ENOENT 意味着）**文件确实在**的那些：这一轮一个字都没写。
          // 它们以前会被当成「空白」而覆盖回种子；现在只被跳过，并且在这里点名，
          // 免得调用方以为「没出现在 seeded 里 = 一定是仲裁者的裁决」。
          unreadable,
          delegationDepth,
          isMirrorMatch: st.isMirrorMatch === true,
          playbook,
          nextStep:
            '意图文件已种好，AI 已经开始被引导。请按 playbook 架设常驻编制：' +
            '每阵营 1 个阵营指挥官（用 subagent 建一次），之后全程用 send_message 复用。',
        }
      },
    }),
  )


  // ---------------------------------------------------------------- 自转目标（替代 workflow）
  //
  // 为什么需要这个工具：DSH 的 create_goal 工具要求「顶层代理 + 直接的人类指令」
  // （dsh-tool-goal 里 hasDirectHumanInput() 对 session.header.origin === 'subagent'
  //  直接返回 false），所以子代理和孙代理永远建不了目标，跑完一轮就 inactive，
  // 上级等它就等于死锁 —— 这正是当初只能用 workflow 脚本轮询的原因。
  //
  // 但那个检查只在**工具层**，ctx.goals 这个**服务**没有限制。插件在自己的作用域里
  // 给调用者本身建目标，就绕开了「必须有真人指令」这条（它防的是代理自我授权无限
  // 循环，而这里是产品明确设计的常驻编制，且有 maxGoalRounds 硬上限兜底）。
  //
  // 有了它，workflow 就完全不需要了：参谋自转、指挥官等消息、对局结束各自收尾。
  const goalService = () => {
    try {
      return ctx.get('goals')
    } catch {
      return null
    }
  }
  const goalView = (g) =>
    g
      ? {
          id: String(g.id),
          revision: g.revision,
          objective: g.objective,
          phase: g.phase,
          activation: g.activation,
          roundsStarted: g.roundsStarted,
          maxGoalRounds: g.maxGoalRounds,
          blockedReason: g.blockedReason || null,
        }
      : null

  ctx.tools.register(
    defineTool({
      name: 'feiyu_goal',
      description:
        '给自己建立/查看/结束一个**持续目标**，让这一轮结束后自动继续下一轮，直到目标完成或轮次用尽。' +
        '子代理和孙代理没有系统自带的 create_goal（它只允许顶层代理+真人指令），所以靠这个工具自转。' +
        'action=create 建目标（作用于你自己）；action=status 查看当前目标；action=complete 完成并停止自转。',
      output: jsonOutput(),
      parameters: {
        action: {
          type: 'string',
          required: true,
          description: 'create=建立目标并开始自转；status=查看；complete=标记完成并停止自转。',
        },
        objective: {
          type: 'string',
          description: 'action=create 时必填：完成条件，写成可判断的真假命题。',
        },
        maxGoalRounds: {
          type: 'number',
          description: '最大自转轮次（安全阀），默认 200。到顶会自动停下，不会无限跑。',
        },
        target: {
          type: 'string',
          description:
            'action=complete 时可选：要关掉谁的 goal（agent 名字，如 corps-a 或 corps-a/war）。' +
            '不传 = 关自己。**这是 lead 一局打完时统一关灯用的** —— 否则每个 agent 都要' +
            '自己醒过来读 state.txt 才知道结束，会各自空转好几轮。',
        },
        all: {
          type: 'boolean',
          description:
            'action=complete 时配合 target 使用：true = 关掉该 agent 及其所有后代。' +
            'lead 收尾时最省事的一发。',
        },
      },
      async execute(args, exec) {
        const agent = exec.agent
        if (!agent) throw new Error('feiyu_goal 需要一个调用方 agent')
        const goals = goalService()
        if (!goals) {
          throw new Error(
            '当前 profile 没有 goals 服务（@deepseek-ai/dsh-tool-goal 未启用），无法自转。' +
              '请把 tool-goal 加进预设。',
          )
        }

        if (args.action === 'status') {
          return { ok: true, agent: String(agent.id), goal: goalView(goals.get(agent)) }
        }

        if (args.action === 'complete') {
          // ---- 关灯：默认关自己，也可以由 lead 指定别人 ----
          //
          // 为什么需要这个：feiyu_goal 原本只能作用于调用者自己，于是「一局打完了」
          // 这件事只有每个 agent 自己醒过来读 state.txt 才会发现 —— 而它们多半正睡在
          // wait_agent 里。实测（2026-11-30）分出胜负后 8 个 agent 各自又空转了好几轮，
          // 每轮都是真金白银。所以给 lead 一个一次关掉整棵树的手段。
          const wanted = args.target ? String(args.target).trim() : null
          const sweep = args.all === true

          if (!wanted) {
            const cur = goals.get(agent)
            if (!cur) return { ok: true, note: '当前没有目标，无需完成', goal: null }
            if (cur.phase === 'complete') return { ok: true, note: '目标已经是完成状态', goal: goalView(cur) }
            const done = goals.complete(agent, { id: cur.id, revision: cur.revision })
            return { ok: true, completed: true, goal: goalView(done) }
          }

          // 解析目标 agent：优先按名字找，其次当成 id
          const agentsSvc = ctx.get('agents')
          const found = []
          try {
            const me = agent
            // roots: 从自己往上找到树根，再整棵树里搜名字
            const root = typeof me.root === 'function' ? me.root() : me
            const kids = typeof me.descendants === 'function' ? me.descendants() : null
            const pool = []
            if (kids && typeof kids[Symbol.iterator] === 'function') {
              for (const k of kids) pool.push(k)
            }
            if (typeof me.find === 'function') {
              const hit = me.find(wanted)
              if (hit) pool.push(hit)
            }
            if (root && typeof root.find === 'function') {
              const hit = root.find(wanted)
              if (hit) pool.push(hit)
            }
            for (const a of pool) {
              if (!a) continue
              const nm = String(a.name || a.id || '')
              if (nm === wanted || String(a.id) === wanted) found.push(a)
            }
          } catch {
            /* fall through to the fallback below */
          }

          if (found.length === 0) {
            // 兜底：agents 服务上常见的按名字查法
            for (const key of ['get', 'byName', 'find']) {
              try {
                const fn = agentsSvc && agentsSvc[key]
                if (typeof fn !== 'function') continue
                const a = fn.call(agentsSvc, wanted)
                if (a) {
                  found.push(a)
                  break
                }
              } catch {
                /* next */
              }
            }
          }

          if (found.length === 0) {
            return {
              ok: false,
              error:
                `找不到 agent「${wanted}」。可用 list_agents 看准确名字。` +
                `（注意：跨代理关灯依赖宿主暴露 agent 树，如果你是在子代理里调用，可能只搜得到自己的后代。）`,
            }
          }

          const stopped = []
          const skipped = []
          const stopOne = (a) => {
            try {
              const cur = goals.get(a)
              if (!cur) {
                skipped.push({ agent: String(a.name || a.id), reason: '没有目标' })
                return
              }
              if (cur.phase === 'complete') {
                skipped.push({ agent: String(a.name || a.id), reason: '已经是完成状态' })
                return
              }
              goals.complete(a, { id: cur.id, revision: cur.revision })
              stopped.push(String(a.name || a.id))
            } catch (e) {
              skipped.push({ agent: String(a.name || a.id), reason: String(e?.message ?? e) })
            }
          }

          for (const a of found) {
            stopOne(a)
            if (sweep) {
              try {
                const kids = typeof a.descendants === 'function' ? a.descendants() : null
                if (kids && typeof kids[Symbol.iterator] === 'function') for (const k of kids) stopOne(k)
              } catch {
                /* 拿不到后代就算了，至少关了它自己 */
              }
            }
          }

          // ★ 2026-12-03: 这里原来恒 ok:true，于是一个都没关掉时（目标 agent 名只匹配到
          // 别人的后代、或 goals.complete 全抛）lead 看到 ok:true 就以为灯全灭了，
          // 而 agents 实际还在自转烧 token。判据只能是「有没有真的关掉」。
          // 注意别改上面那一支：action=complete 对「我自己当前没有目标」返回 ok:true 是
          // 正确的（灯本来就是灭的），与这里「点了别人却一个都没关掉」不是一回事。
          // ★ 2026-12-03: 上一版刚从恒 true 改成恒 false，矫狂过头了。
          //
          // 「目标没有 goal」和「目标已经完成」也会落到 skipped 里，而那两种情况
          // 灯**本来就是灭的**。把它们报成 ok:false，lead 收尾时会以为「没关成，
          // 还得再试」，白多一轮 —— 和原来那个假绿灯是同一种毛病的反面。
          //
          // 判据只能看 reason：stopOne 只会产生三种，前两种是良性的。
          const BENIGN_SKIP = new Set(['没有目标', '已经是完成状态'])
          const hardFails = skipped.filter((s) => !BENIGN_SKIP.has(String(s.reason)))
          if (stopped.length === 0 && hardFails.length > 0) {
            return {
              ok: false,
              target: wanted,
              sweep,
              stopped,
              skipped,
              error:
                `一个目标都没关掉（${hardFails.length} 个真失败）：` +
                hardFails.map((s) => `${s.agent}（${s.reason}）`).join('；') +
                `。它们的 goal 仍在，会继续自转烧 token。`,
            }
          }

          return {
            ok: true,
            target: wanted,
            sweep,
            stopped,
            skipped,
            note:
              `已关掉 ${stopped.length} 个目标` +
              (sweep ? '（含后代）' : '') +
              '。agent 下次被唤醒时不会再自转。',
          }
        }

        if (args.action !== 'create') {
          throw new Error(`未知 action：${args.action}（只支持 create / status / complete）`)
        }

        const objective = String(args.objective || '').trim()
        if (objective.length < 4) {
          throw new Error('action=create 需要 objective（至少四个字），写清"满足什么条件才算完成"')
        }

        // 已经有未完成的目标时不要硬建：create 会抛。
        // 直接告诉调用者当前目标，让它自己决定是接着用还是先 complete。
        const cur = goals.get(agent)
        if (cur && cur.phase !== 'complete') {
          return {
            ok: true,
            created: false,
            note:
              '你已经有一个未完成的目标，没有重复创建。如果你要换目标，先 action=complete 结束它。',
            goal: goalView(cur),
          }
        }

        const maxGoalRounds = Number(args.maxGoalRounds) > 0 ? Math.floor(Number(args.maxGoalRounds)) : 200
        const created = goals.create(agent, { objective, maxGoalRounds })
        return { ok: true, created: true, goal: goalView(created) }
      },
    }),
  )
  // ---------------------------------------------------------------- 意图写入（参数化）
  //
  // 为什么需要这个工具：在这之前，参谋是**手写** strategy_pN.txt 的 key=value 文本。
  // 一次写入要产出 7 行，其中 6 行是纯格式（enable / 四个 gather 键 / pose / weight /
  // target_kind），只有 `# 理由` 那行有内容。而写错的代价不是"多花几秒"：
  //   · 权重和不为 1.00 → 静默生效，AI 的配比是错的
  //   · target_kind 拼错    → 模组忽略，AI 保持旧目标（可能正在送兵）
  //   · enemy_king 漏了 leash → 部队走到一半被拽回，看起来像"挂上了却不动"
  // 而重载窗现在是 1 拍 = 5 秒（单人默认），一个错要等约 5 秒才能靠下一轮修正。
  //
  // 把格式固化在这里之后，参谋只需要给「4 个数字 + 枚举 + 理由」，格式归零。
  const POSE_NAMES = [
    'age_up', 'capture_point', 'combat', 'combat_naval', 'defense', 'economy',
    'offense', 'ranged', 'religion', 'siege', 'upgrade', 'wall',
  ]
  // 与模组 AI_ParsePlayerIntent 里的 ALIAS 表逐条对齐 —— 那边已经能兜住的别名，
  // 这边就提前归一化，别让调用方以为自己写错了。
  const POSE_ALIAS = {
    defend: 'defense', defence: 'defense', defense: 'defense',
    offence: 'offense', offend: 'offense',
    attack: 'offense', aggro: 'offense', rush: 'offense', raid: 'offense',
    econ: 'economy', boom: 'economy', develop: 'economy',
    tech: 'upgrade', research: 'upgrade',
    age: 'age_up', ageup: 'age_up', advance: 'age_up', castle: 'age_up',
    wall_off: 'wall', walls: 'wall',
    religion_focus: 'religion',
    range: 'ranged', archer: 'ranged',
    naval: 'combat_naval',
    hold: 'defense', turtle: 'defense',
  }
  const TARGET_KINDS = [
    'none', 'hold', 'point',
    'enemy_tc', 'enemy_army', 'enemy_landmark', 'enemy_building', 'enemy_king',
  ]
  const TARGET_PLANS = ['Attack', 'Defend', 'Move', 'TownLife', 'DoNothing']

  // 建造评分类别。
  //
  // 2026-11-30 静态逆向：引擎数据里其实有 **17 个** default_*_utility 键，
  // 不是最初以为的 4 个。
  //
  // ⚠️ 其中 3 个（weapon / entity / securing_structure）出厂值是 -1。
  // **那不是「关闭」哨兵** —— 实测 `entities` 袋里有 154 个蓝图在用，而
  // `default_entity_utility` 就是 -1。**-1 表示「这一类没有基数权重」。**
  // 乘上去仍然没有意义（没有基数可乘），所以照样不暴露，但理由要说对。
  //
  // ⚠️ `player_upgrade`（1200）看着权重最高，实际上它只覆盖 **14 个奥斯曼帝王级
  // 独特科技**（`player_upgrades` 袋全部是 `_ott`）。对其它文明它是**空集**，
  // 推多高都不会有行为变化 —— 2026-11-30 连推 1.6/2.5/2.0 三轮毫无效果，
  // 就是类别错位。**兵种等级升级归 `upgrade`（500），不归它。**
  //
  // 值是一个**评分倍数**：>1 更想要，<1 更不想要，1.0 = 没意见（模组会跳过）。
  // 括号里是出厂值，用来看一个倍数算不算显著。
  //
  // 为什么这个旋钮特别重要：模组注释写着「这是唯一能触达 AI 建造逻辑的旋钮；
  // 姿态 / 配比 / 目标都做不到」（eng_143）。
  const BUILD_CATEGORIES = [
    ['squad', 600], // 小队（默认军事单位生产）
    ['production', 1000], // 兵营 / 靶场 / 马厩
    ['defensive', 600], // 塔 / 城堡 / 墙
    ['upgrade', 500], // 科技 / 兵种等级升级 ← 想升兵种等级用这个
    ['popcap', 500], // 人口建筑（房子）
    ['landmark', 800], // 地标
    ['resource_gatherer', 1000], // 采集建筑（伐木场等）
    ['resource_dropoff', 1000], // 资源回收点
    ['expansion_base', 80], // 扩张基地
    ['player_upgrade', 1200], // ⚠️ 只覆盖 14 个奥斯曼帝王科技；其它文明是空集
    ['siege_weapon', 780], // 攻城器械
    ['ability', 995], // 能力
    ['depletable_resource', 500], // 有限资源点
    ['infinite_resource', 500], // 无限资源点
  ]
  const BUILD_NAMES = BUILD_CATEGORIES.map((x) => x[0])

  // ---- 阶段 → 建造倍数表（buildPhase 的展开表）----
  //
  // 为什么要有它：`build` 现在只能一次手填 14 个倍数，而参谋团每几秒就要决策一次，
  // 让它每轮现算 14 个数是浪费也不稳。阶段表把「现在该干什么」压缩成一个词。
  //
  // 数值选择依据（单人版交接 §3.1 ② + eng_143/eng_192）：
  //   · 实测 1.2~1.5 已能明显改变建造倾向；> 2 会让 AI 疯狂堆这一类、别的全停摆
  //   · production 与 siege_weapon 抢同一份生产预算 ⇒ 同一阶段里不要同时抬两个
  //   · expansion_base 出厂只有 80，乘 1.3 只加 24 点，观察不出来 ⇒ 阶段表里不用它
  //   · player_upgrade 只覆盖 14 个奥斯曼帝王科技，对其它文明是空集 ⇒ 阶段表里不用它
  //   · 想升兵种等级用 upgrade(500)，不是 player_upgrade
  //
  // ⚠️ 这些倍数是**起点**不是结论：全部没有做过 A/B 对照局（交接 §8 第 1 件就是
  //    要做这件事）。改这张表时要跑两局同图同文明对比 comp= 与 sqwalk 才算数。
  const BUILD_PHASES = {
    // 开局：先别被房子卡住，同时把兵营/靶场的底子铺上。
    opening: { popcap: 1.5, production: 1.25, resource_gatherer: 1.2 },
    // 升封建：科技/升级优先，生产跟上，人口不让卡。
    feudal: { upgrade: 1.4, production: 1.3, popcap: 1.3 },
    // 成军：全力产兵。production 与 squad 一起抬 —— 前者造建筑、后者造单位。
    army: { production: 1.6, squad: 1.4, popcap: 1.4 },
    // 龟缩：防御工事优先，但生产不能停（停了我们反推不出去）。
    turtle: { defensive: 1.6, popcap: 1.3, production: 1.15 },
  }

  // ---- 分阶段意图（ai_stage_*）----
  //
  // 模组侧早就支持「意图时间线」：一份文件里排好「400 tick 守、460 tick 推」，由模组
  // 自己在每个模拟 tick 上按序叠加 —— 指挥官不必每 10 秒醒一次重写文件。
  // 但插件侧从来只**保住**手写的 ai_stage_*（preservedIntentLines），一个写者都没有，
  // 于是 DETAIL.md 教人手写、工具却写不出来。`stages` 这个参数把那一半补上。
  //
  // ⚠️ 语法照模组抄，不是这边发明的（mod/aiassistant.scar 的 AI_StageEntry）：
  //      ai_stage_count=<N>
  //      ai_stage_<n>_at=<模拟 tick>
  //      ai_stage_<n>_<field>   field ∈ {pose, pose_weight, gather_<资源>,
  //                                      build_<类别>, target_<字段>, ability}
  //    对不上的字段名会被模组打成 `[AI] STAGE pN ERROR ... unknown stage field`
  //    ——解析在、应用没有。所以这边对不上就**报错不写**，不制造第二种假绿灯。
  //
  // 上限 8 段也是抄的（模组的 AI_STAGE_MAX）：超了模组夹到 8 并打
  // "the higher stages are IGNORED"，文件看着排好了、实际只跑前 8 段。
  const AI_STAGE_MAX = 8

  // 阶段字段 → `ai_stage_<n>_<x>` 里的那个 <x>。
  // 与扁平键的对应就是「去掉 ai_ 前缀」（模组注释原话），所以别在这里另起名字。
  const STAGE_FIELD_OF = {
    pose: 'pose',
    poseWeight: 'pose_weight',
    weight: 'pose_weight', // 模组两种写法都收（AI_StageEntry: pose_weight | weight）
    gather: 'gather', // 特殊：拆成 gather_food / gather_wood / gather_gold / gather_stone
    build: 'build', // 特殊：build_<类别>
    buildPhase: 'build', // 特殊：先按 BUILD_PHASES 展开，再走 build_<类别>
    abilities: 'ability', // 特殊：拼成一条 name:优先级,name:优先级
    ability: 'ability',
    targetKind: 'target_kind',
    targetX: 'target_x',
    targetZ: 'target_z',
    targetPlan: 'target_plan',
    targetLeash: 'target_leash',
    targetRange: 'target_range',
  }
  const STAGE_LEGAL_KEYS = ['at'].concat(Object.keys(STAGE_FIELD_OF))

  const normalizePose = (raw) => {
    const n = String(raw || '').trim().toLowerCase()
    if (POSE_NAMES.indexOf(n) >= 0) return { pose: n, note: null }
    if (POSE_ALIAS[n]) return { pose: POSE_ALIAS[n], note: `pose '${raw}' 按别名归一成 '${POSE_ALIAS[n]}'` }
    return { pose: null, note: null }
  }

  /**
   * 把 `stages:[...]` 展开成模组认识的 `ai_stage_*` 行。
   *
   * 纯函数：不读 args、不写盘、不知道 tick —— 只做「参数 → 文件行」的翻译，
   * 校验结论放进 errors / warnings 交回调用方（由 execute 决定是拒写还是放行）。
   *
   * 为什么不复用下面 execute 里那一大段扁平校验：扁平段的 gather 必须和 = 1.00、
   * 一次调用只写一组值；而阶段是**叠加**语义 —— 模组按 key 覆盖（AI_StageMergeInto），
   * 只给 gather.food 是完全合法的，其余资源沿用文件里扁平的 ai_gather_*。
   * 硬套扁平的「和必须 1.00」会把正确的用法判成错的。
   *
   * @returns {{count:number, lines:string[], keysByStage:object,
   *            needs:{build:number[], ability:number[], target:number[]},
   *            errors:string[], warnings:string[]}}
   */
  const parseStages = (raw) => {
    const out = {
      count: 0,
      lines: [],
      keysByStage: {}, // {2: ['at','pose','build_production',...]} —— 复盘用
      // 哪几段用到了【被多人闸门管】的三族键。空数组 = 这段只碰 pose/gather，多人局也安全。
      needs: { build: [], ability: [], target: [] },
      errors: [],
      warnings: [],
    }
    if (raw === undefined || raw === null) return out
    if (!Array.isArray(raw)) {
      out.errors.push(
        `stages 必须是数组（每项一个阶段对象）。收到的是 ${raw === null ? 'null' : typeof raw} —— ` +
          `形如 [{at:400, pose:'defense'}, {at:460, pose:'ranged', buildPhase:'army'}]。`,
      )
      return out
    }
    if (raw.length === 0) {
      out.warnings.push(
        'stages 是空数组：这次不写任何分阶段意图，也**不会**删掉文件里已有的 ai_stage_* 时间线。',
      )
      return out
    }
    if (raw.length > AI_STAGE_MAX) {
      out.errors.push(
        `stages 给了 ${raw.length} 段，超过模组上限 ${AI_STAGE_MAX} 段（mod 的 AI_STAGE_MAX）—— ` +
          `多出来的段模组会**直接忽略**（[AI] STAGE ... the higher stages are IGNORED），` +
          `而文件里看着像排好了。砍到 ${AI_STAGE_MAX} 段以内，或拆成几次调用分别写。`,
      )
      return out
    }

    const RES_KEYS = ['food', 'wood', 'gold', 'stone']
    const atList = []
    out.count = raw.length
    out.lines.push(`ai_stage_count=${raw.length}`)

    for (let i = 0; i < raw.length; i += 1) {
      const n = i + 1
      const st = raw[i]
      const tag = `stages[${i}]（第 ${n} 段）`
      const err = (m) => out.errors.push(`${tag} ${m}`)
      const warn = (m) => out.warnings.push(`${tag} ${m}`)
      if (st === null || typeof st !== 'object' || Array.isArray(st)) {
        err(`必须是对象，形如 {at:400, pose:'defense'}。`)
        continue
      }
      const has = (k) => Object.prototype.hasOwnProperty.call(st, k) && st[k] !== undefined && st[k] !== null

      // ---- at：正整数模拟 tick ----
      // 模组侧 at 认不出数字时**永不触发**（st.atRaw ⇒ "has no ai_stage_N_at; this stage
      // NEVER fires"），所以这里直接拒写，而不是让它写进文件后永远沉默。
      let atNum = null
      if (!has('at') || String(st.at).trim() === '') {
        err('缺 at —— 必须给这个阶段生效的**模拟 tick**（引擎 8 simtick/秒，400 ≈ 开局后 50 秒）。')
      } else {
        const a = Number(st.at)
        if (!Number.isFinite(a) || !Number.isInteger(a) || a <= 0) {
          err(`at='${st.at}' 必须是正整数（模拟 tick，不是秒、不是拍）。`)
        } else {
          atNum = a
          atList.push({ n, at: a })
        }
      }

      // ---- 未知键：先挑出来，再逐个字段翻译 ----
      for (const k of Object.keys(st)) {
        if (STAGE_LEGAL_KEYS.indexOf(k) >= 0) continue
        if (k === 'abilties') {
          err(`不认识键 'abilties' —— 拼写应该是 abilities（{能力短名: 整数优先级}）。`)
        } else if (k === 'applyAtTick' || k === 'apply_at_tick') {
          err(`apply_at_tick 是**顶层**键，不能放进阶段 —— 阶段的生效时刻用 at（模组对此有明文报错）。`)
        } else if (k === 'enable' || k === 'intent_enable') {
          err(`enable 是**顶层**键，不能放进阶段（阶段不携带「接管开关」）。`)
        } else if (k === 'delay' || k === 'second' || k === 'seconds' || k === 'time') {
          err(
            `不认识键 '${k}' —— 阶段的时刻叫 at，单位是**模拟 tick**不是秒。` +
              `换算：simtick = 现在的 simtick + 秒 × ${SIMTICK_PER_SEC}（feiyu_status 的 simtick 字段）。`,
          )
        } else {
          err(`不认识键 '${k}'。阶段里能用：${STAGE_LEGAL_KEYS.join(' / ')}。`)
        }
      }

      const kv = [] // 这一段的 `x=y`（不带 ai_stage_N_ 前缀）
      const used = []
      const put = (suffix, value) => {
        kv.push(`${suffix}=${value}`)
        used.push(suffix)
      }

      // ---- pose ----
      if (has('pose') && String(st.pose).trim() !== '') {
        const r = normalizePose(st.pose)
        if (r.pose === null) err(`pose '${st.pose}' 不是合法姿态。合法值：${POSE_NAMES.join(' / ')}`)
        else {
          put('pose', r.pose)
          if (r.note) warn(r.note)
        }
      }
      // ---- 姿态权重（模组认 pose_weight 与 weight 两种写法，这里统一发 pose_weight）----
      const pwRaw = has('poseWeight') ? st.poseWeight : has('weight') ? st.weight : undefined
      if (pwRaw !== undefined) {
        const w = Number(pwRaw)
        if (!Number.isFinite(w) || w < 0 || w > 1) err(`poseWeight ${pwRaw} 必须在 0~1 之间`)
        else put('pose_weight', w)
      }

      // ---- gather：对象拆成 4 个键（阶段里**允许只给一部分**）----
      if (has('gather')) {
        const g = st.gather
        if (g === null || typeof g !== 'object' || Array.isArray(g)) {
          err('gather 必须是对象，如 {food:0.4, wood:0.3}。')
        } else {
          let sum = 0
          let cnt = 0
          for (const k of Object.keys(g)) {
            if (RES_KEYS.indexOf(k) < 0) {
              err(`gather.${k} 不认识 —— 只有 ${RES_KEYS.join(' / ')}（模组会把它当 gather_${k} 拒收）。`)
              continue
            }
            const v = Number(g[k])
            if (!Number.isFinite(v) || v < 0 || v > 1) {
              err(`gather.${k} = ${g[k]} 非法（必须是 0~1 的数字）。`)
              continue
            }
            put(`gather_${k}`, v)
            sum += v
            cnt += 1
          }
          if (cnt > 0 && cnt < RES_KEYS.length) {
            warn(
              `gather 只给了 ${cnt} 项 —— 阶段是**叠加**的：其余资源沿用文件里扁平的 ` +
                `ai_gather_*，没写扁平键就是模组出厂配比（food 0.40 / wood 0.25 / gold 0.33 / stone 0.02）。`,
            )
          }
          if (cnt === RES_KEYS.length && Math.abs(sum - 1) > 0.02) {
            warn(
              `gather 四项都给全了，但和 = ${sum.toFixed(2)}，不是 1.00。` +
                `在阶段里这是**合法**的（模组按 key 覆盖、不归一化），但四项全给就等于整组替换 —— ` +
                `差多少配比就偏多少。`,
            )
          }
        }
      }

      // ---- build / buildPhase：段内的 buildPhase 也展开成 build_<类别> ----
      let stBuild = {}
      if (has('build')) {
        const b = st.build
        if (b === null || typeof b !== 'object' || Array.isArray(b)) err('build 必须是对象，如 {production:1.3}。')
        else stBuild = { ...b }
      }
      if (has('buildPhase') && String(st.buildPhase).trim() !== '') {
        const phKey = String(st.buildPhase).trim().toLowerCase()
        const table = BUILD_PHASES[phKey]
        if (!table) {
          err(`buildPhase '${st.buildPhase}' 不认识。合法值：${Object.keys(BUILD_PHASES).join(' / ')}`)
        } else {
          // 显式 build 覆盖同名类别（与扁平段同一套规则）
          const over = Object.keys(stBuild).filter((k) => table[k] !== undefined)
          stBuild = { ...table, ...stBuild }
          warn(
            `buildPhase='${phKey}' 已展开成 ${Object.keys(table).length} 类倍数` +
              (over.length ? `；其中 ${over.join(' / ')} 被段内 build 覆盖。` : '。'),
          )
        }
      }
      if (Object.keys(stBuild).length > 0) {
        for (const k of Object.keys(stBuild)) {
          if (BUILD_NAMES.indexOf(k) < 0) {
            err(`build.${k} 不认识。合法类别：${BUILD_NAMES.join(' / ')}`)
          }
        }
        // 按 BUILD_NAMES 的固定顺序发（阶段签名 AI_StageSig 吃的是文件顺序，
        // 顺序随对象字面量抖动会让同一份时间线每拍判成"定义变了"而重新触发）。
        for (const cat of BUILD_NAMES) {
          if (stBuild[cat] === undefined) continue
          const v = Number(stBuild[cat])
          if (!Number.isFinite(v) || v <= 0) {
            err(
              `build.${cat} = ${stBuild[cat]} 非法：模组只在 n > 0 时接受评分倍数，` +
                '0 或负数会被**静默忽略**（模组 ai_build_* 那条分支写的是 n > 0）。',
            )
            continue
          }
          put(`build_${cat}`, v)
        }
      }

      // ---- abilities：对象 → 一条 `name:优先级,name:优先级` ----
      // 模组用 ^([^:]+):(-?%d+)$ 逐段拆，所以名字里不许有冒号/逗号、优先级必须是整数。
      const ab = has('abilities') ? st.abilities : has('ability') ? st.ability : undefined
      if (ab !== undefined) {
        if (ab === null || typeof ab !== 'object' || Array.isArray(ab)) {
          err('abilities 必须是对象 {能力短名: 整数优先级}，如 {monk_conversion:-1}。')
        } else {
          const pairs = []
          for (const nm of Object.keys(ab)) {
            const pr = Number(ab[nm])
            if (!Number.isInteger(pr)) {
              err(`abilities.${nm} = ${ab[nm]} 必须是**整数**优先级（-1 = 禁用，>0 = 重设；模组只认 name:整数）。`)
              continue
            }
            if (nm === '' || /[,:]/.test(nm)) {
              err(`abilities 的键 '${nm}' 不能含逗号或冒号（模组按 name:优先级 拆行）。`)
              continue
            }
            pairs.push(`${nm}:${pr}`)
          }
          if (pairs.length > 0) put('ability', pairs.join(','))
        }
      }

      // ---- target ----
      let stKind = null
      if (has('targetKind') && String(st.targetKind).trim() !== '') {
        stKind = String(st.targetKind).trim().toLowerCase()
        if (TARGET_KINDS.indexOf(stKind) < 0) {
          err(`targetKind '${st.targetKind}' 非法。合法值：${TARGET_KINDS.join(' / ')}`)
          stKind = null
        } else put('target_kind', stKind)
      }
      for (const [k, suffix] of [['targetX', 'target_x'], ['targetZ', 'target_z']]) {
        if (!has(k)) continue
        const v = Number(st[k])
        if (!Number.isFinite(v)) err(`${k} = ${st[k]} 不是数字（相对该 AI 自己 TC 的偏移）。`)
        else put(suffix, v)
      }
      if (has('targetPlan') && String(st.targetPlan).trim() !== '') {
        const plan = String(st.targetPlan).trim()
        const hit = TARGET_PLANS.find((x) => x.toLowerCase() === plan.toLowerCase())
        if (!hit) err(`targetPlan '${plan}' 非法。合法值：${TARGET_PLANS.join(' / ')}（首字母大写）`)
        else {
          if (hit !== plan) warn(`targetPlan '${plan}' 已归一为 '${hit}'（引擎要求首字母大写）`)
          put('target_plan', hit)
        }
      }
      for (const [k, suffix] of [['targetLeash', 'target_leash'], ['targetRange', 'target_range']]) {
        if (!has(k)) continue
        const v = Number(st[k])
        if (!Number.isFinite(v)) err(`${k} = ${st[k]} 不是数字。`)
        else put(suffix, v)
      }
      // point 缺坐标：模组按 key 叠加，这段只给 kind 的话坐标会沿用文件里扁平的
      // ai_target_x/z —— 没写就是 nil，Encounter 建不出来。
      if (stKind === 'point' && !has('targetX') && !has('targetZ')) {
        warn(
          'targetKind=point 但本段没给 targetX/targetZ —— 坐标会沿用文件里扁平的 ai_target_x/z，' +
            '没有就是空 ⇒ Encounter 建不出来（部队不会动，也不会报错）。',
        )
      }

      // ---- 汇总本段 ----
      if (atNum !== null) out.lines.push(`ai_stage_${n}_at=${atNum}`)
      for (const s of kv) out.lines.push(`ai_stage_${n}_${s}`)
      out.keysByStage[n] = ['at'].concat(used)
      if (kv.length === 0) {
        warn(`只有 at、没有任何字段 —— 这一段什么都不做（模组会打 WARN "has no fields; it does nothing"）。`)
      }
      // 多人闸门要看的：这三族键各自出现在哪几段
      if (used.some((k) => k.startsWith('build_') || k === 'build')) out.needs.build.push(n)
      if (used.indexOf('ability') >= 0) out.needs.ability.push(n)
      if (used.some((k) => k.startsWith('target_') || k === 'target_kind')) out.needs.target.push(n)
    }

    // 时段顺序：不硬性要求递增（模组按序号叠加、后一段赢），但倒序几乎一定是笔误。
    for (let i = 1; i < atList.length; i += 1) {
      if (atList[i].at <= atList[i - 1].at) {
        out.warnings.push(
          `stages 的 at 不是递增的（第 ${atList[i - 1].n} 段 ${atList[i - 1].at} → 第 ${atList[i].n} 段 ${atList[i].at}）` +
            `—— 模组按**序号**叠加、后一段赢，不是按时刻排序。倒序通常是笔误。`,
        )
      }
    }
    return out
  }

  ctx.tools.register(
    defineTool({
      name: 'feiyu_intent',
      description:
        '把一条指挥意图**参数化写入**意图文件（替代手写 key=value）。' +
        '会在写入前校验格式，并把不合规矩的地方作为 warning 返回 —— 手写时这些错是静默的：' +
        '权重和不为 1.00、target_kind 拼错、enemy_king 漏了 leash，都会让 AI 照旧行动。' +
        '支持一次写多个受控 AI。只写意图，不驱动任何东西。' +
        '\n**提前量 `leadSeconds`（秒）**：按 feiyu_status 的 armyTrend 里那支敌军的 velocity，' +
        '把 point 目标的 targetX/targetZ 推到「它 N 秒后会在的位置」。' +
        '① **只在 targetKind=point 上有意义** —— enemy_* 由引擎自己重新求解目标，叠加提前量会指错，给了会告警并忽略；' +
        '② ⚠️ **它是设伏，不是追人**：用点目标追移动中的敌人会震荡（实测每 35 秒改一次坐标，部队 distHome 在 40~106 之间来回摆，5 分钟没接上）。' +
        '正确用法是把兵提前放到敌人必经之路上等它来，N 取**我军赶到那个点的秒数**（骑兵约 6 格/秒），不是敌人到达的秒数；' +
        '③ 缺速度数据（还在热身 / 敌人在远离 / 数据超过 ' +
        `${LEAD_MAX_AGE_SEC} 秒）时**不会静默生效**：会明确告警说明原因，并按原样写入坐标；` +
        `④ 上限 ${LEAD_MAX_SEC} 秒，超过会截断并告警；` +
        '⑤ 返回体的 `lead` 段保留 input（原坐标）/ derived（推导后）/ leadSeconds / sample（用的是哪次采样）—— 复盘就看这一段。' +
        '想拿趋势做判断/选目标，先读 feiyu_status 的 armyTrend。' +
        '\n**`apply_at_tick` —— 意图会在【约定的模拟 tick】生效**，而不是各机器各自的下一次轮询。' +
        '这是多人局同步的前提：没有它，两端会在不同 simtick 应用到不同内容，立刻掉同步' +
        '（2026-12-01 实测：同一个 simtick=560 上，对端应用的是 `economy|none`、本机是 `point|300|200|Move` → C06T09R09X-01）。' +
        `默认由插件按 state.txt 的 simtick 推算（+${APPLY_AT_LEAD_SIMTICK} simtick = ${APPLY_AT_LEAD_SEC} 秒）。一般不用管；` +
        '要自己定就用 `leadSeconds`。**读不到 simtick 时这个字段不写**，并在 warnings 里说明「多人局可能因此不同步」—— 不会静默跳过。' +
        '\n**文件里手写的键会被保留**：这工具是整文件覆盖，但写之前会读一遍现有文件，' +
        '把**不属于自己白名单**的行原样接在正文后面（`ai_stage_*` 时间线、' +
        '`ai_scan_every` / `ai_apply_every` / `ai_econ_every`、' +
        '以及你自己的 `#` 注释）。保留的键名在返回体的 `preserved` 里列出来。' +
        '（例外是 `stages`：**传了它就整条时间线由本工具重写**，文件里旧的 `ai_stage_*` 行会被替换；' +
        '不传则照旧原样保留。）' +
        '（`apply_at_tick` 是例外：读得到 simtick 时它由本工具写，你手写的那一行会被**替换**；' +
        '读不到 simtick 时本工具不写它，你手写的那一行才会被保留。）' +
        '\n**`stages` —— 分阶段意图（时间线）**：一次排好「什么 tick 用哪套意图」，' +
        '由**模组自己**在到点时应用（AI_StageApplyDue），不必每 10 秒醒来重写文件。' +
        '每项 = `{at, ...任意扁平键}`，`at` 是**模拟 tick**（引擎 ' +
        `${SIMTICK_PER_SEC} simtick/秒，起点是 state.txt 的 simtick），` +
        `上限 ${AI_STAGE_MAX} 段（模组 AI_STAGE_MAX，超了模组会忽略多出来的段）。` +
        '例：[{at:400, pose:"defense", buildPhase:"turtle"}, {at:460, pose:"ranged", buildPhase:"army"}]。' +
        '段内可用：pose / poseWeight / gather / build / buildPhase / abilities / ' +
        'targetKind / targetX / targetZ / targetPlan / targetLeash / targetRange。' +
        '阶段是**叠加**语义：只给 gather.food 也合法（其余沿用文件里扁平的 ai_gather_*），' +
        '后一段覆盖前一段的同名字段；`buildPhase` 在段内照样展开成 `ai_stage_N_build_*`。' +
        '⚠️ 多人局走同一道闸门：段里出现 build / abilities / target 的键就整条拒收' +
        '（阶段只决定「什么时候应用」，不改变「哪些动词会被复制」）；只带 pose / gather 的段可以写。' +
        '\n⚠️ 但白名单**内**的扁平键（`ai_pose` / `ai_gather_*` / `ai_target_*` / `ai_build_*` / `ai_ability`）' +
        '仍然是「这次传什么就有什么」：没传的会被清掉，模组按整份文件重建意图表，缺的键回落到出厂值。' +
        '要保住它们就得在这次调用里一起传。',
      output: jsonOutput(),
      parameters: {
        players: {
          type: 'array',
          items: { type: 'number' },
          description: '要写哪些 AI 的意图（引擎玩家编号，1-8）。与 player 二选一，可多写。',
        },
        player: { type: 'number', description: '单个玩家编号的简写。' },
        enable: { type: 'boolean', description: 'ai_intent_enable，默认 true。设 false = 解除接管。' },
        pose: { type: 'string', description: `战略姿态。合法值：${POSE_NAMES.join(' / ')}（常见别名如 attack/rush/econ/tech 会被自动归一）。` },
        poseWeight: { type: 'number', description: '姿态权重 0~1，建议 0.6~0.9。' },
        gather: {
          type: 'object',
          description: '四资源配比 {food, wood, gold, stone}，四项之和必须 = 1.00。',
          properties: {
            food: { type: 'number' },
            wood: { type: 'number' },
            gold: { type: 'number' },
            stone: { type: 'number' },
          },
        },
        targetKind: {
          type: 'string',
          description:
            `目标类型。合法值：${TARGET_KINDS.join(' / ')}。point 需要同时给 targetX/targetZ。` +
            '⚠️ **多人局整组拒收**（targetKind / targetX / targetZ / targetPlan / targetLeash / targetRange 一起）：' +
            '它落到引擎的 Encounter，而 Encounter 是 Lua 层对象、不参与锁步复制 —— 只有托管那个 AI 的机器建得出，' +
            '对端建不出来 ⇒ 部队一动两端模拟就分叉。多人局只能控 pose + gather。' +
            '实测同一局相隔 30 秒：point|0,0|Defend（部队原地不动）安全；' +
            'enemy_army|Attack（316 格外，部队要出动）同一拍掉同步。' +
            '判据是「这条命令有没有真的让部队动起来」，不是参数对不对。' +
            '见 plugin/skill/SKILL.md 的「一之二」与 docs/多人版能力边界-2026-12-03.md。',
        },
        targetX: {
          type: 'number',
          description:
            'point 模式的目标相对该 AI 自己 TC 的 X 偏移（不是世界坐标）。' +
            '给了 leadSeconds 时会写入推导后的值，返回体的 lead.input 里保留原值。',
        },
        targetZ: {
          type: 'number',
          description:
            'point 模式的目标相对该 AI 自己 TC 的 Z 偏移（不是世界坐标）。' +
            '给了 leadSeconds 时会写入推导后的值，返回体的 lead.input 里保留原值。',
        },
        leadSeconds: {
          type: 'number',
          description:
            '提前量（秒）：按 feiyu_status 的 armyTrend 里那支敌军的 velocity（格/秒），把 targetX/Z 推到「它 N 秒后会在的位置」。' +
            '**只在 targetKind=point 上有意义**，其它 kind 给了会告警并忽略（enemy_* 由引擎自己重新求解目标，加提前量会指错）。' +
            '⚠️ 它是**设伏不是追人**：用点目标追移动中的敌人会震荡（实测每 35 秒改一次坐标，部队 distHome 在 40~106 之间来回摆，5 分钟没接上）。' +
            '正确用法是把兵提前放到敌人必经之路上等它来，N 取**我军赶到那个点的秒数**（骑兵约 6 格/秒），不是敌人到达的秒数。' +
            `上限 ${LEAD_MAX_SEC} 秒（超过截断并告警）。` +
            '缺速度数据（还在热身 / 敌人消失 / 数据超过 ' +
            `${LEAD_MAX_AGE_SEC} 秒）时不会静默生效：会告警说明原因，并按原样写入坐标。` +
            '\n**同一个数字还决定 `apply_at_tick`（意图在哪个 simtick 生效）**：' +
            `不给就用默认 ${APPLY_AT_LEAD_SEC} 秒（+${APPLY_AT_LEAD_SIMTICK} simtick）；` +
            `给了就按 ×${SIMTICK_PER_SEC} 换算（引擎 ${SIMTICK_PER_SEC} simtick/秒），` +
            `上限同样是 ${LEAD_MAX_SEC} 秒（= +${LEAD_MAX_SEC * SIMTICK_PER_SEC} simtick）。`,
        },
        leadEnemy: {
          type: 'number',
          description:
            '用哪个敌方玩家的速度算提前量（引擎编号，见 feiyu_status 的 armyTrend.byPlayer）。' +
            '省略 = 自动挑 distToOurTC 最小、且有可用速度的那个（最迫近的威胁）。' +
            '多 AI 同时写意图时建议显式指定 —— 否则所有人生成的是同一个位移向量。',
        },
        targetPlan: {
          type: 'string',
          description:
            `Encounter 计划：${TARGET_PLANS.join(' / ')}（首字母大写）。` +
            '\n⚠️ 判据更正（2026-12-03）：`Attack` 的 `start` 是**阶段名**（字符串 "Main"），' +
            '实现在 `phases.Main` 表里；`Move` / `Defend` 的 `start` 是**函数**。' +
            '**两种都是正常写法** —— 早先那句「`Attack.start` 要是 `<function>` 才算好」是错的，' +
            '据此判出的「Attack 是空壳」已撤回（实测 `[AI] ENC Attack.phases.Main = table: ...`，实现一直在）。' +
            '判断 Attack 到底可不可用，只看**部队有没有真的动**：' +
            '`[AI] TGT pN -> ... plan=Attack squads=N` 之后再读 distHome / 位置，别拿 start 的类型当证据。',
        },
        targetLeash: {
          type: 'number',
          description:
            '脱离距离。必须 ≥ 到目标距离 ×1.5，给小了部队会在途中犹豫或被拽回。' +
            '\n**多人局长途行军请显式给 `targetLeash`。**' +
            '多人局里这个值【不做任何本地派生】：不给就固定 600。' +
            '原因是派生要用世界坐标（`ceil(dist × 1.5) + 200`），而两台机器采到的 dist ' +
            '只要有一点不同，建的 Encounter 就不同 ⇒ 掉同步。' +
            '固定 600 换来的是「两台机器一致」，代价是「跨图长途可能被拽回」——' +
            '那是统一的战术不便，不是分叉。实测 2026-12-01 23:14：调用方给 100、' +
            'dist≈323、模组改成 524，9 秒后掉线。',
        },
        targetRange: { type: 'number', description: '交战距离，Attack 计划必须非零，常用 30。' }, 
          // ⚠️ 2026-12-02: target 在多人局被整体拒收（见 hasTarget 那段注释）。
          // 放在 targetRange 后面而不是 targetKind 上，是因为 targetKind/targetX/targetZ/
          // targetPlan/targetLeash/targetRange 会被 hasTarget 一起拦下，写在这里离得近。
        build: {
          type: 'object',
          description:
            '建造评分倍数（唯一能触达 AI 建造逻辑的旋钮，共 14 类）。' +
            '值 >1 更想要、<1 更不想要、1.0 等于没意见（可省略）。' +
            '例：{production:1.3, defensive:0.7}。' +
            '类别（括号里是出厂权重，用来看倍数是否显著）：squad(600) / production(1000) / ' +
            'defensive(600) / upgrade(500) / popcap(500) / landmark(800) / ' +
            'resource_gatherer(1000) / resource_dropoff(1000) / expansion_base(80) / ' +
            'player_upgrade(1200) / siege_weapon(780) / ability(995) / ' +
            'depletable_resource(500) / infinite_resource(500)。' +
            '⚠️ weapon / entity / securing_structure 出厂值是 -1，但那不是「关闭开关」：' +
            '-1 表示这一类没有基数权重（entities 袋有 154 个蓝图在用，而默认值就是 -1），' +
            '乘上去仍然没有意义，所以不暴露。' +
            '⚠️ player_upgrade 虽然权重 1200 最高，但只覆盖 14 个奥斯曼帝王级独特科技；' +
            '对其它文明是空集，推多高都不会有行为变化。**兵种等级升级用 upgrade(500)。**' +
            '⚠️ **多人局直接拒绝**：它只有托管该 AI 的机器能应用，对端拿不到句柄 ⇒ 必掉同步，' +
            '所以多人局里带 build 的调用会返回 ok:false（原因见 errors），一个字都不写。',
          properties: {
            squad: { type: 'number' },
            production: { type: 'number' },
            defensive: { type: 'number' },
            upgrade: { type: 'number' },
            popcap: { type: 'number' },
            landmark: { type: 'number' },
            resource_gatherer: { type: 'number' },
            resource_dropoff: { type: 'number' },
            expansion_base: { type: 'number' },
            player_upgrade: { type: 'number' },
            siege_weapon: { type: 'number' },
            ability: { type: 'number' },
            depletable_resource: { type: 'number' },
            infinite_resource: { type: 'number' },
          },
        },
        abilities: {
          type: 'object',
          description:
            '能力开关（比建造倍数更细的一层：不改它想要什么，改它被允许做什么）。' +
            '键是能力蓝图短名，值是整数优先级：-1 = 禁用，>0 = 重设优先级（出厂常用 500）。' +
            '例：{monk_conversion: -1, market_trading: -1}。' +
            '979 个合法短名见 aoe4ai-ai-kit/knowledge/ability_pbg_names.txt；' +
            '另有 8 个 AIAbilityBag（fireship_target / mangonel_toggle_incendiary / market_trading / ' +
            'monastery_create_relic / monk_conversion / khan_attack_speed_arrow / ' +
            'khan_defensive_arrow / khan_maneuver_arrow）。' +
            '名字不在注册表里时模组会打 [AI] ABILITY ... unknown name，不会静默失败。' +
            '⚠️ **多人局直接拒绝**（与 build 同一类：本地评分/权限表，对端拿不到句柄）。',
          additionalProperties: { type: 'number' },
        },
        command: {
          type: 'object',
          description:
            '**直接指挥引擎**，绕开内置 AI 的评分函数（比 build 倍数硬一层）。' +
            '形状：一个对象，两个字段 —— action 是 train 或 build，arg 是对应的蓝图短名。' +
            '例：train:<squad 蓝图> 排一个兵；build:<entity 蓝图> 让村民去盖一座建筑（v1007 新增）。' +
            '模组侧走 BP_GetSquadBlueprint + EGroup_Create/EGroup_Add + ' +
            'LocalCommand_EntityBuildSquad：在【我们自己那座】蓝图名含 siege 的建筑上排一个训练单。' +
            '蓝图名从 plugin/knowledge/units-mp.json 的 key、或 aoe4_units_producers.csv 的 ' +
            'squad_blueprint_name 查（同一栋建筑各文明叫法不同：building_unit_siege_control_eng / ' +
            'building_unit_siege_jpn / building_unit_siege_workshop_lan —— 所以名字由调用方给全）。' +
            '建筑还没造出来时模组每拍重试，打 CMD ... no siege building owned yet。' +
            '⚠️ **多人局直接拒绝**（与 build 同一类：LocalCommand_* 是本地引擎写操作，对端复制不了）。',
          additionalProperties: true,
        },
        buildPhase: {
          type: 'string',
          description:
            '阶段名，展开成一组建造倍数（build 的语法糖，省得每轮手填 14 个数）。' +
            '合法值：opening（开局：人口+生产）/ feudal（升封建：升级+生产）/ ' +
            'army（成军：生产+小队+人口）/ turtle（龟缩：防御+人口+少量生产）。' +
            '显式 build 里同名的类别会覆盖展开值（例：{buildPhase:"army", build:{production:1.2}}）。' +
            '⚠️ 这套倍数是起点、没做过 A/B 对照局，用之前先跑两局同图同文明比 comp=。' +
            '⚠️ 多人局同样被拒（它最终就是 build）。' +
            '\n段内也能用（`stages:[{at:400, buildPhase:"turtle"}]`）—— 那时展开成 `ai_stage_N_build_*`。',
        },
        stages: {
          type: 'array',
          description:
            '**分阶段意图**（时间线）：[{at:400, pose:"defense"}, {at:460, pose:"ranged", buildPhase:"army"}]。' +
            '每项一个阶段，`at` 是**模拟 tick**（正整数；引擎 8 simtick/秒，起点见 state.txt 的 simtick），' +
            `其余键与顶层同名同义（pose / poseWeight / gather / build / buildPhase / abilities / ` +
            `targetKind / targetX / targetZ / targetPlan / targetLeash / targetRange），` +
            `最多 ${AI_STAGE_MAX} 段。` +
            '展开成模组的 ai_stage_count / ai_stage_N_at / ai_stage_N_<字段>（gather 拆 4 个键，' +
            'build 拆成 build_<类别>，abilities 拼成一条 name:优先级,name:优先级）。' +
            '阶段是**叠加**：模组按序号应用、后一段覆盖同名字段，只给一部分 gather 也合法。' +
            '⚠️ 多人局走同一道闸门 —— 段里有 build / abilities / target 就整条拒收，' +
            '只带 pose / gather 的段可以写。' +
            '⚠️ 传了就重写整条时间线（文件里旧的 ai_stage_* 行会被替换）。',
        },
        reason: { type: 'string', description: '一句话理由，会写成文件第一行的 # 注释。复盘时全靠它。' },
        dryRun: { type: 'boolean', description: 'true = 只校验不写，返回将要写入的文本。' },
      },
      async execute(args, exec) {
        const warnings = []
        const errors = []

        // ---- 玩家列表 ----
        let players = Array.isArray(args.players) ? args.players.filter((n) => Number.isFinite(n)) : []
        if (players.length === 0 && Number.isFinite(args.player)) players = [args.player]
        if (players.length === 0) {
          throw new Error('feiyu_intent 需要 players:[...] 或 player:N —— 引擎玩家编号，取自 feiyu_status 的 players[].player')
        }
        for (const p of players) {
          if (p < 1 || p > 8 || Math.floor(p) !== p) errors.push(`玩家编号 ${p} 非法（必须是 1~8 的整数）`)
        }

        // ---- buildPhase：阶段 → 建造倍数表的语法糖 ----
        //
        // 必须在【多人闸门】之前展开：闸门读的是 args.build，如果等到校验段才展开，
        // 多人局会看到一个「没传 build」的调用 —— 闸门放行、然后写成 14 个倍数，
        // 而模组在多人局会静默忽略。那就是又一次假绿灯。
        //
        // 显式 build 覆盖同名类别（先展开表，再叠用户给的值）。
        if (args.buildPhase !== undefined && args.buildPhase !== null && String(args.buildPhase).trim() !== '') {
          const phKey = String(args.buildPhase).trim().toLowerCase()
          const table = BUILD_PHASES[phKey]
          if (!table) {
            errors.push(
              `buildPhase '${args.buildPhase}' 不认识。合法值：${Object.keys(BUILD_PHASES).join(' / ')}` +
                `（也可以不用 buildPhase，直接手写 build:{...}）。`,
            )
          } else {
            const explicit = args.build && typeof args.build === 'object' && !Array.isArray(args.build) ? args.build : {}
            args.build = { ...table, ...explicit }
            const over = Object.keys(explicit).filter((k) => table[k] !== undefined)
            warnings.push(
              `buildPhase='${phKey}' 已展开成 ${Object.keys(table).length} 类倍数` +
                (over.length ? `；其中 ${over.join(' / ')} 被显式 build 覆盖。` : '。'),
            )
          }
        }
        // ---- 分阶段意图：stages → ai_stage_* ----
        //
        // 位置有讲究：必须和 buildPhase 一样放在【多人闸门】**之前**。闸门读的是
        // hasBuild / hasAbilities / hasTarget，如果等闸门之后再展开，多人局看到的就是一个
        // 「没传 build / abilities / target」的调用 —— 放行，然后写出一份带 build 倍数
        // 的时间线。那就正好踩了红线：一个不受闸门管、又会改变 AI 行为的东西。
        //
        // needs 里记录哪几段用到了这三族键，闸门据此拒收并说清是**第几段**。
        const stageParsed = parseStages(args.stages)
        for (const e of stageParsed.errors) errors.push(e)
        for (const w of stageParsed.warnings) warnings.push(w)
        const stageLines = stageParsed.lines

        // ---- 按【正在运行的模组版本】决定哪些动词可以用 ----
        //
        // 判据不是「这个动词好不好」，而是「引擎会不会把它的结果同步给对端」：
        //
        //   pose     AIPlayer_SetStrategicBaseIntention        引擎复制 ✓
        //   gather   AIPlayer_SetGathererDistributionOverride  引擎复制 ✓
        //   target   Encounter_Create/_AddSquad/_Stop         不复制 ✗
        //   build    AIPlayer_PushScoreMultiplier              不复制 ✗
        //   ability  AIPlayer_SetAbilityPriorityOverride       不复制 ✗
        //
        // 不复制的那三个，只有【托管该 AI 的机器】能执行，对端什么都不会发生；
        // 锁步要求两端模拟一致 ⇒ 一旦它真的改变了单位行为，立刻分叉。
        //
        // 2026-12-02 决定性实测（同一局、相隔 30 秒）：
        //   point|0,0|Defend  squads=35  at=-152,-188（自家 TC）⇒ 部队不动 ⇒ 安全
        //   enemy_army|Attack squads=42  at=117,-28（316 格外）  ⇒ 部队真动 ⇒ 同拍掉线
        //   帧 7224 两台 CRC 都是 4ca2836c；帧 7225 一个 fa93f817 一个 f5dd6cef
        //
        // ★ 所以这里是【版本能力表】，不是硬编码的 if：
        //   · 单人版全是 true（单机没有对端，不存在分叉）
        //   · 多人版从 20 起禁 build/ability，从 26 起禁 target
        //   · 将来 target 在多人局修好（比如改用 AI_CreateEncounter）⇒ 抬版本号，
        //     只改这张表一行，插件的其余部分一个字都不用动
        //   · 未知版本 + 多人局 ⇒ 保守全禁 + 明确警告（宁可少给能力，不要假绿灯）
        //     —— 但【单机局豁免】：老版本单人 mod 仍然全部放行，不能因为读不出版本
        //        就把单机功能砍掉。
        {
          // ★ THE DECISION MUST NOT LOOK AT modver AT ALL.
          //
          // Two earlier attempts got this wrong in a way that would have bitten the
          // single-player line, so the reasoning is written down here.
          //
          // Attempt 1: a table keyed by exact modver (22/23/24/25/26). It silently
          //   went stale -- by the time the multiplayer mod shipped v39 the table
          //   stopped at 26, so every real match fell through to 'unknown version'.
          //
          // Attempt 2: a range rule (n === 22 -> solo, n >= 23 -> multiplayer).
          //   Worse, because it *hardcodes the assumption that the single-player
          //   line stays on 22 forever*. The single-player fork is a live codebase
          //   -- it will bump its own version the first time it fixes anything.
          //   On that day the plugin would read `n >= 23` and start denying build /
          //   ability / target to the single-player build as if it were multiplayer.
          //
          // The mistake both shared: the two mods advance in ONE number space, so
          // the number cannot identify which line is running. And it does not need
          // to, because the allow/deny question never depended on the version:
          //
          //   单机局 -> 没有对端 -> 不可能分叉 -> 三个动词全开
          //   多人局 -> 有对端   -> 不参与锁步复制的动词一律禁
          //
          // `sync=` already answers that, and it is written by BOTH mods. So this
          // constant is version-independent on purpose, and `modver` is used only to
          // make the error message say which build the caller is on.
          //
          // ⚠️ When a future version genuinely makes one of these safe in multiplayer
          // (only if a replicated command path is found -- Encounter and
          // PushScoreMultiplier are local-only), do NOT reintroduce a version check.
          // Make the mod itself report the capability, e.g. a `caps=` line in
          // state.txt, and read that. A number cannot carry this.
          // ★ 2026-12-03: 上一次【成功读到】的模式。用于半截 state.txt 时的退路。
//   'multiplayer' | 'single' | null（从未读到过）
const LAST_KNOWN_MODE = { value: null }

const MP_CAPS = { build: false, ability: false, target: false, command: false }

// ★ 2026-12-04: 第四条「只有托管该 AI 的机器能执行」的动词 —— 直接排单。
//
// 模组侧走 LocalCommand_EntityBuildSquad（+ EGroup_Create/Add），那是对**本地引擎**
// 写一个训练队列，对端复制不了 ⇒ 多人局必分叉，与 build / ability / target 同一类。
// 模组自己也在 AI_ApplyCommandIntent 的第一句挡了多人局（双保险）。

          const hasBuild =
            (args.build !== undefined && args.build !== null &&
              typeof args.build === 'object' && Object.keys(args.build).length > 0) ||
            stageParsed.needs.build.length > 0
          const hasAbilities =
            (args.abilities !== undefined && args.abilities !== null &&
              typeof args.abilities === 'object' && Object.keys(args.abilities).length > 0) ||
            stageParsed.needs.ability.length > 0
          // ★ 2026-12-03: targetPlan / targetLeash / targetRange 也算「给了 target」。
          //
          // 从前判据只看 targetKind/X/Z，只传 plan、只传 leash 时 hasTarget=false，
          // 闸门放行，后面照样把 ai_target_plan/leash/range 写进文件 ——
          // 「整组拒收」的承诺（见 targetKind 的 description）没做到。
          // 而这三个键同样只在托管该 AI 的机器上生效，同样会分叉。
          const hasTarget =
            (args.targetKind !== undefined && args.targetKind !== null &&
              String(args.targetKind).trim() !== '') ||
            (args.targetPlan !== undefined && args.targetPlan !== null &&
              String(args.targetPlan).trim() !== '') ||
            args.targetX !== undefined || args.targetZ !== undefined ||
            args.targetLeash !== undefined || args.targetRange !== undefined ||
            stageParsed.needs.target.length > 0

          const hasCommand =
  (args.command !== undefined && args.command !== null &&
    typeof args.command === 'object' &&
    Object.keys(args.command).length > 0) ||
  (Array.isArray(stageParsed.needs.command) && stageParsed.needs.command.length > 0)

if (hasBuild || hasAbilities || hasTarget || hasCommand) {
            let mpKnown = false
            let isMultiplayer = false
            let mpWhy = ''
            let mpIncomplete = false
            // ★ 2026-12-03: 半截 state.txt 时的退路。
            //
            // 上一版直接「拒写」，那会误伤单人局：state.txt 每拍整篇重写，
            // 撞上重写是常态 —— 单人玩家会随机拿到 ok:false。
            // 而单人局没有任何分叉风险，拒写是白白浪费一轮。
            //
            // 所以：读不全时用【上一次成功读到的模式】。真正的危险情形（多人局）
            // 仍然被挡住，而单人局不会被误伤。
            let modver = null
            let stText = null
            try {
              stText = await readFile(path.join(gameDirOf(), 'state.txt'), 'utf8')
            } catch (e) {
              mpWhy = `读不到 state.txt（${String(e?.message ?? e)}）`
            }
            if (stText !== null) {
              let st = null
              try {
                st = parseState(stText)
                modver = (st.raw && st.raw.modver) || null
              } catch (e) {
                mpWhy = `state.txt 解析失败（${String(e?.message ?? e)}）`
              }
              if (st !== null) {
                // ★ Half-written state.txt is the dangerous case, and it is NOT
                // the same as "no match running". The mod rewrites the whole file
                // each tick (no atomic replace -- its own comment says so), so a
                // read that lands mid-rewrite has no sync= line at all.
                //
                // Before this fix an unknown sync= fell through to mpKnown=false,
                // which ALLOWED build/abilities/target. That is the wrong side:
                // those three are exactly the verbs that desync a lockstep match.
                // Writing intents before a match exists is normal and stays
                // allowed, so the distinction has to be `complete`, not `mpKnown`.
                mpIncomplete = (st.complete === false)
                const syncVal = String((st.raw && st.raw.sync) || '').trim().toLowerCase()
                if (syncVal.startsWith('multiplayer')) {
                  mpKnown = true
                  isMultiplayer = true
                  LAST_KNOWN_MODE.value = 'multiplayer'
                } else if (syncVal.startsWith('single')) {
                  mpKnown = true
                  isMultiplayer = false
                  LAST_KNOWN_MODE.value = 'single'
                } else if (syncVal === '') {
                  mpWhy = 'state.txt 里没有 sync= 行（模组正在整篇重写它，或者模组版本太旧）'
                } else {
                  mpWhy = `state.txt 的 sync= 行认不出来：'${syncVal.slice(0, 40)}'`
                }
              }
            }

            // 单机局：没有对端，不可能分叉 ⇒ 三个动词全放行，与版本无关。
            // 这条必须放在版本判断【之前】：老模组读不出 modver 时不能连累单机。
            if (mpKnown && !isMultiplayer) {
              // 什么都不做：落到下面正常写文件的路径
            } else if (mpKnown && isMultiplayer) {
              const caps = MP_CAPS
              const verText = modver === null
                ? '未知（state.txt 没有 modver= 行）'
                : String(modver)
              // 版本未知时的保守解：三个动词一律不许。
              // 理由：宁可少给一个能力，也不要「插件说 ok、模组静默不应用、30 秒后掉线」。
              const eff = caps
              const bad = []
              const reasons = []
              // ★ 新增 stages 之后：这三族键也可能藏在**阶段**里（ai_stage_N_build_* 等）。
              // 模组的阶段叠加最终落到同一批引擎写操作上，所以「顶层不许」和「阶段里不许」
              // 必须是同一条线 —— 这一句把违禁的段号说出来，别让调用方去数。
              const stageWhy = (ns) =>
                ns.length > 0 ? `〔其中 stages 第 ${ns.join('、')} 段〕` : ''
              if (hasBuild && !eff.build) {
                bad.push('build')
                reasons.push('build 走 AIPlayer_PushScoreMultiplier（不复制）' + stageWhy(stageParsed.needs.build))
              }
              if (hasAbilities && !eff.ability) {
                bad.push('abilities')
                reasons.push('abilities 走 SetAbilityPriorityOverride（不复制）' + stageWhy(stageParsed.needs.ability))
              }
              if (hasCommand && !eff.command) {
                bad.push('command（整组：直接排单 train:<squad>）')
                reasons.push(
                  'command 走 LocalCommand_EntityBuildSquad（本地引擎写一个训练队列，不复制）' +
                    stageWhy(stageParsed.needs.command || []),
                )
              }
              if (hasTarget && !eff.target) {
                bad.push('target（整组：kind/x/z/plan/leash/range 任一项）')
                reasons.push('target 走 Encounter_Create/_AddSquad/_Stop（不复制）' + stageWhy(stageParsed.needs.target))
              }
              if (bad.length > 0) {
                return {
                  ok: false,
                  errors: [
                    `多人局（modver=${verText}）不支持 ${bad.join(' / ')}：` +
                      reasons.join('；') + '。' +
                      `它们是『只有托管该 AI 的机器能执行』的本地引擎写操作 —— ` +
                      `对端拿不到句柄，什么都没有发生，而锁步要求两端模拟一致，` +
                      `所以一旦命令真的改变了单位行为，立刻分叉。` +
                      `实测 2026-12-02（同一局、相隔 30 秒）：` +
                      `point|0,0|Defend 打自家 TC，部队原地不动 ⇒ 安全；` +
                      `enemy_army|Attack 打 316 格外的敌军 ⇒ 同一拍掉同步（帧 7225 分叉）。` +
                      `多人局现在只能控 pose + gather（这两个引擎会复制）。` +
                      `分阶段意图（stages）走的是同一条线：只带 pose / gather 的段可以写，` +
                      `带 build / abilities / target 的段整条拒收 —— 阶段只是「什么时候应用」，` +
                      `不改变「哪些动词会被复制」。` +
                      `见 docs/发现-target通道不可用-2026-12-02.md。`,
                  ],
                  warnings: args.dryRun === true
                    ? [
                        'dryRun 也拒绝：这几个动词在多人局不是「能不能写」的问题 —— ' +
                          '它们的结果到不了对端，所以连「将要写什么」都不给预览。',
                      ]
                    : [],
                  wrote: [],
                }
              }
              // ★ 2026-12-03: 这里以前写「版本已知且允许 ⇒ 继续（v22 单机版、或将来修好
              // target 的版本）」，与现状脱节 —— MP_CAPS 全 false，多人局一律拒收，
              // 不存在「版本够老就能用」这回事。
              // 走到这里说明 mpKnown && isMultiplayer 且三个动词都没触发 —— 即只传了 pose/gather。
            } else if (mpIncomplete && LAST_KNOWN_MODE.value === 'multiplayer') {
              // ★ 2026-12-03: 读到半截 state.txt —— 这是【最危险】的一支，不是「没开对局」。
              //
              // state.txt 每拍整篇重写、没有原子替换。撞上重写的读法会缺 sync= 行，
              // 从前它落到 mpKnown=false 然后【放行】—— 而这三个动词正是会让锁步分叉的那三个。
              // 判不了的时候要选对错里更安全的一边：拒写，让调用方下一拍重试。
              return {
                ok: false,
                errors: [
                  `这一份 state.txt 没读全（${mpWhy}）—— 判不出是不是多人局，` +
                    `而 build / abilities / target 在多人局会让两端分叉。` +
                    `所以这次【一个字都不写】。等一拍（约 5 秒）重读 state.txt 再调一次。` +
                    `如果你确定这局是单人（或还没开局），先把 pose / gather 单独传进来，` +
                    `那两组在任何情况下都安全。`,
                ],
                warnings: [],
                players: args.player !== undefined ? [args.player] : args.players ?? [],
                fields: {},
                wrote: [],
              }
            } else if (!mpKnown) {
              // 走到这里的三种情况，全部放行：
              //   (a) state.txt 根本读不到（没开对局 —— 写意图文件是正常操作）
              //   (b) 半截文件，但【上一次成功读到的是单人局】⇒ 没有分叉风险
              //   (c) 半截文件，且从未读到过模式 ⇒ 不能因为一次读不全就把单人玩家挡在外面
              //
              // ★ 2026-12-03: 上一版 (b)(c) 也拒写，那会误伤单人局。
              // state.txt 每拍整篇重写、没有原子替换，撞上重写是常态 ——
              // 单人玩家会随机拿到 ok:false，而单人局根本没有分叉风险。
              warnings.push(
                `读不到可用的 state.txt（${mpWhy}）—— 这一步放行：没开对局时写意图文件是正常的。` +
                  `⚠️ 但如果你【正在一局多人对战里】，build / abilities / target 在多人局一律被拒` +
                  `（与模组版本无关）。看不到 state.txt 本身可能就是个信号。`,
              )
            }
          }
        }

        // ---- 姿态 ----
        const fields = {}
        if (args.pose !== undefined && args.pose !== null && String(args.pose).trim() !== '') {
          const r = normalizePose(args.pose)
          if (r.pose === null) {
            errors.push(`pose '${args.pose}' 不是合法姿态。合法值：${POSE_NAMES.join(' / ')}`)
          } else {
            fields.ai_pose = r.pose
            if (r.note) warnings.push(r.note)
          }
        }
        if (args.poseWeight !== undefined) {
          const w = Number(args.poseWeight)
          if (!Number.isFinite(w) || w < 0 || w > 1) errors.push(`poseWeight ${args.poseWeight} 必须在 0~1 之间`)
          else fields.ai_pose_weight = w
        }

        // ---- 采集配比 ----
        if (args.gather && typeof args.gather === 'object') {
          const g = args.gather
          const keys = ['food', 'wood', 'gold', 'stone']
          const vals = {}
          let sum = 0
          let any = false
          for (const k of keys) {
            if (g[k] === undefined || g[k] === null) continue
            const v = Number(g[k])
            if (!Number.isFinite(v) || v < 0 || v > 1) {
              errors.push(`gather.${k} = ${g[k]} 非法（必须是 0~1 的数字）`)
              continue
            }
            vals[k] = v
            sum += v
            any = true
            // 0.45 是战法库里的软规矩，不是引擎限制 —— 只警告，不拒绝。
            if (v > 0.45) {
              warnings.push(
                `gather.${k} = ${v} 超过 0.45。战法库要求说明为什么不担心反向失衡` +
                  `（单一资源过高会让另一种资源断供）。`,
              )
            }
          }
          if (any) {
            if (Math.abs(sum - 1) > 0.02) {
              errors.push(
                `四资源之和 = ${sum.toFixed(2)}，必须 = 1.00（模组不会归一化，差多少 AI 就按多少采）。` +
                  `已给的：${JSON.stringify(vals)}`,
              )
            } else if (Math.abs(sum - 1) > 1e-9) {
              // ★ 2026-12-03: 容差窗口内也要出声。
              //
              // 从前只有 |sum-1| > 0.02 才报错，0.98 / 1.02 静默通过、连 warning 都没有
              // （实测 {food:0.5, wood:0.48} 拿到 ok:true 且无任何提示，配比实打实偏 2%）。
              // 模组不归一化，差多少就按多少采 —— 所以「在容差内」只意味着不拒绝，
              // 不意味着没偏。这里补一条 warning，把实际和值与偏差写出来。
              //
              // 1e-9 而不是 > 0：IEEE-754 下 0.4+0.3+0.2+0.1 = 0.9999999999999999，
              // 完美合法的配比也会被 > 0 命中，那种噪声不该报警。
              const dev = sum - 1
              warnings.push(
                `四资源之和 = ${sum.toFixed(3)}，不是 1.00（偏差 ${dev > 0 ? '+' : ''}${dev.toFixed(3)}）。` +
                  `在 ±0.02 容差内所以不拒绝，但模组不会归一化 —— 差多少配比就偏多少。` +
                  `已给的：${JSON.stringify(vals)}`,
              )
            }
            for (const k of keys) {
              if (vals[k] !== undefined) fields[`ai_gather_${k}`] = vals[k]
            }
          }
        }

        // ---- 目标 ----
        let kind = null
        if (args.targetKind !== undefined && args.targetKind !== null && String(args.targetKind).trim() !== '') {
          kind = String(args.targetKind).trim().toLowerCase()
          if (TARGET_KINDS.indexOf(kind) < 0) {
            errors.push(`targetKind '${args.targetKind}' 非法。合法值：${TARGET_KINDS.join(' / ')}`)
            kind = null
          } else {
            fields.ai_target_kind = kind
          }
        }
        if (kind === 'point') {
          if (!Number.isFinite(args.targetX) || !Number.isFinite(args.targetZ)) {
            errors.push('targetKind=point 必须同时给 targetX 与 targetZ（相对该 AI 自己 TC 的偏移）')
          }
        }
        if (Number.isFinite(args.targetX)) fields.ai_target_x = Number(args.targetX)
        if (Number.isFinite(args.targetZ)) fields.ai_target_z = Number(args.targetZ)
        if (args.targetPlan !== undefined && args.targetPlan !== null && String(args.targetPlan).trim() !== '') {
          let plan = String(args.targetPlan).trim()
          const hit = TARGET_PLANS.find((x) => x.toLowerCase() === plan.toLowerCase())
          if (!hit) {
            errors.push(`targetPlan '${String(args.targetPlan)}' 非法。合法值：${TARGET_PLANS.join(' / ')}（首字母大写）`)
          } else {
            if (hit !== plan) warnings.push(`targetPlan '${plan}' 已归一为 '${hit}'（引擎要求首字母大写）`)
            fields.ai_target_plan = hit
          }
        }
        if (Number.isFinite(args.targetLeash)) fields.ai_target_leash = Number(args.targetLeash)
        if (Number.isFinite(args.targetRange)) fields.ai_target_range = Number(args.targetRange)

        // ---- 提前量（leadSeconds）：把 point 目标推到「敌人 N 秒后会在的位置」 ----
        //
        // ⚠️ 定位是**设伏**，不是追人。实测 2026-12-01：拿 point 目标追人、每 35 秒改一次
        // 坐标，部队 distHome 在 40~106 之间来回摆，5 分钟没接上。原因是点目标每次重建
        // Encounter 都让部队改向，而目标点自己也在动 —— 它永远在追一个移动的点。
        // 正确用法：算出敌人 N 秒后到哪，把兵**提前放到那里**等它来。
        // N 取「我军赶到那个点所需的秒数」，不是「敌人到达的秒数」。
        //
        // 为什么可以把速度加到 targetX/Z 上：ai_target_x/z 是**相对自己 TC 的偏移**，而速度
        // 是世界坐标系的向量 —— 两者只差一个平移（没有旋转、没有缩放），位移可以直接相加。
        // 但反过来**绝对不能**把绝对世界坐标（units / army 行那套）直接写进 ai_target_x/z。
        let leadInfo = null
        const leadSecRaw = args.leadSeconds
        if (args.leadEnemy !== undefined && args.leadEnemy !== null && !Number.isFinite(args.leadEnemy)) {
          // 不静默：写错玩家编号会让「用哪支敌军的速度」变成自动挑，复盘时对不上账。
          warnings.push(
            `leadEnemy='${args.leadEnemy}' 不是数字（引擎玩家编号，1-8），已忽略并按「distToOurTC 最小的敌人」自动挑。`,
          )
        }
        if (leadSecRaw !== undefined && leadSecRaw !== null && String(leadSecRaw).trim() !== '') {
          let leadSec = Number(leadSecRaw)
          if (!Number.isFinite(leadSec)) {
            errors.push(
              `leadSeconds '${leadSecRaw}' 不是数字（单位是秒）。提前量没法推导 —— ` +
                `不想推导就别给这个参数，别给一个看不懂的值。`,
            )
          } else if (leadSec <= 0) {
            warnings.push(`leadSeconds=${leadSec} ≤ 0，等于不推导；已忽略，targetX/targetZ 按原样写入。`)
          } else {
            let clamped = false
            if (leadSec > LEAD_MAX_SEC) {
              clamped = true
              warnings.push(
                `leadSeconds=${leadSec} 超过上限 ${LEAD_MAX_SEC} 秒，已截断到 ${LEAD_MAX_SEC} 秒。` +
                  `再往前就是瞎猜：骑兵 7.5 格/秒 × ${LEAD_MAX_SEC} 秒 = ${Math.round(7.5 * LEAD_MAX_SEC)} 格，` +
                  `超过大多数交战的纵深，而且这期间敌人的意图早变了。`,
              )
              leadSec = LEAD_MAX_SEC
            }
            if (kind !== 'point') {
              // enemy_* 由引擎自己重新求解「最近的敌方单位/建筑」，叠加提前量没有意义甚至会指错。
              warnings.push(
                `leadSeconds 只在 targetKind='point' 上有意义 —— 当前 targetKind=${kind || '未指定'}。` +
                  `enemy_* 这类目标由引擎自己重新求解「最近的敌方单位/建筑」，叠加提前量会指错。` +
                  `已忽略；targetX/targetZ 按原样写入。`,
              )
              leadInfo = {
                applied: false,
                reason: 'not-point',
                requestedLeadSeconds: leadSec,
                targetKind: kind,
              }
            } else if (!Number.isFinite(args.targetX) || !Number.isFinite(args.targetZ)) {
              // 缺坐标这条上面已经进 errors 了，这里只留一个记号，不重复报同一个错。
              leadInfo = { applied: false, reason: 'point 缺 targetX/targetZ，没有可推导的坐标' }
            } else {
              const input = { targetX: Number(args.targetX), targetZ: Number(args.targetZ) }
              let leadState = null
              let readErr = null
              try {
                // 顺手再采一次样：这一步本身也在喂采样缓冲，所以指挥官多读几次
                // feiyu_status 之后，这里就有速度可用了。
                leadState = parseState(await readFile(path.join(gameDirOf(), 'state.txt'), 'utf8'))
              } catch (e) {
                readErr = String(e?.message ?? e)
              }
              const trend = leadState ? leadState.armyTrend || null : null
              const cands = trend && trend.byPlayer ? Object.values(trend.byPlayer) : []
              // 一个候选为什么不能用（null = 能用）。理由必须能贴给调用方看。
              const why = (c) => {
                if (!c.velocity) return c.velocityReason || '没有速度'
                if (!Number.isFinite(c.sampleAgeSec)) return '采样时间戳丢了'
                if (c.sampleAgeSec > LEAD_MAX_AGE_SEC) {
                  return `速度数据过期（最新采样是 ${c.sampleAgeSec} 秒前，上限 ${LEAD_MAX_AGE_SEC} 秒）`
                }
                return null
              }
              let chosen = null
              let blocked = null
              if (!trend) {
                blocked = `读不到 state.txt${readErr ? `（${readErr}）` : ''}`
              } else if (cands.length === 0) {
                blocked = 'state.txt 里没有任何 army pN 行（模组没在扫敌方，或这一局没有敌方玩家）'
              } else if (Number.isFinite(args.leadEnemy)) {
                const want = Number(args.leadEnemy)
                const hit = cands.find((c) => c.player === want)
                if (!hit) {
                  blocked = `leadEnemy=${want} 在 army 行里不存在（有：${cands.map((c) => 'p' + c.player).join(', ')}）`
                } else if (why(hit)) {
                  blocked = `p${want}: ${why(hit)}`
                } else {
                  chosen = hit
                }
              } else {
                // 默认挑「离我方 TC 最近、且速度可用」的那个 —— 最迫近的威胁。
                const usable = cands
                  .filter((c) => !why(c))
                  .sort((a, b) => (Number.isFinite(a.distToOurTC) ? a.distToOurTC : 1e9) - (Number.isFinite(b.distToOurTC) ? b.distToOurTC : 1e9))
                if (usable.length > 0) chosen = usable[0]
                else blocked = cands.map((c) => `p${c.player}: ${why(c)}`).join('；')
              }
              if (!chosen) {
                // 头号教训：宁可吵，也不许把提前量静默吞掉。
                // blocked 可能是若干条理由拼起来的（每条自带句号），这里去掉尾部句号再收口，
                // 免得出现「。。」这种看起来像 bug 的标点。
                const whyText = String(blocked || '未知原因').replace(/[。;；\s]+$/, '')
                warnings.push(
                  `提前量没生效（缺速度数据）：${whyText}。` +
                    `targetX/targetZ 按原样写入为 ${input.targetX},${input.targetZ}。` +
                    `攒速度的办法：每 5 秒左右读一次 feiyu_status，至少 2 次且 tick= 要变，` +
                    `最新一条采样的年龄要 ≤ ${LEAD_MAX_AGE_SEC} 秒。`,
                )
                leadInfo = {
                  applied: false,
                  reason: 'no-velocity',
                  detail: blocked,
                  requestedLeadSeconds: leadSec,
                  input,
                  candidates: cands.map((c) => ({
                    player: c.player,
                    distToOurTC: c.distToOurTC,
                    status: c.status,
                    sampleAgeSec: c.sampleAgeSec,
                  })),
                }
              } else {
                const v = chosen.velocity
                const dx = v.x * leadSec
                const dz = v.z * leadSec
                // 一格是单位尺度，1 位小数远细于引擎的分辨率，多给几位只是噪声。
                const derivedX = round1(input.targetX + dx)
                const derivedZ = round1(input.targetZ + dz)
                fields.ai_target_x = derivedX
                fields.ai_target_z = derivedZ
                if (v.speed < 0.5) {
                  warnings.push(
                    `被选中的 p${chosen.player} 速度只有 ${v.speed} 格/秒（几乎静止），提前量基本没改变坐标` +
                      `（${input.targetX},${input.targetZ} → ${derivedX},${derivedZ}）。` +
                      `它可能正在原地打 —— 别指望这样设伏。`,
                  )
                }
                if (players.length > 1) {
                  warnings.push(
                    `这次写 ${players.length} 个玩家，提前量对所有人生效（世界坐标系里是同一个位移向量），` +
                      `但「用哪个敌人的速度」是按 distToOurTC 挑的 —— 多 AI 时那可能不是你希望的那支敌军。` +
                      `用 leadEnemy 显式指定。`,
                  )
                }
                // 设伏可行性提示：我军离自家 TC 多远、目标点离 TC 多远。
                // 目标点坐标本身就是「相对自己 TC 的偏移」，所以模长就是它到 TC 的直线距离。
                const oa = leadState && leadState.ourArmyInfo ? leadState.ourArmyInfo : null
                const radius = Math.hypot(input.targetX, input.targetZ)
                let ambushHint = null
                if (oa && Number.isFinite(oa.distHome) && oa.distHome > 0) {
                  const nearSec = Math.abs(oa.distHome - radius) / 6
                  const farSec = (oa.distHome + radius) / 6
                  ambushHint =
                    `我军现在距自家 TC ${oa.distHome} 格、目标点距 TC ${Math.round(radius * 10) / 10} 格 —— ` +
                    `按骑兵 6 格/秒算，赶过去要 ${round1(nearSec)}~${round1(farSec)} 秒。` +
                    `leadSeconds=${leadSec} 只是「敌人 N 秒后在哪」，要让兵真的先到，N 得落在这个区间里。`
                }
                leadInfo = {
                  applied: true,
                  // 复盘三件套：原来的输入坐标 / 推导后的坐标 / 用了多大的提前量
                  input,
                  derived: { targetX: derivedX, targetZ: derivedZ },
                  delta: { x: round1(dx), z: round1(dz) },
                  requestedLeadSeconds: Number(leadSecRaw),
                  leadSeconds: leadSec,
                  clamped,
                  // 速度来自哪一次采样：全给出来，人肉复核全靠这一段
                  velocity: v,
                  enemy: {
                    player: chosen.player,
                    count: chosen.count,
                    position: chosen.position,
                    distToOurTC: chosen.distToOurTC,
                    approachSpeedGps: chosen.approachSpeedGps,
                    etaToOurTC: chosen.etaToOurTC,
                  },
                  sample: {
                    fromTick: v.baseTick,
                    toTick: v.headTick,
                    sampleCount: chosen.sampleCount,
                    windowSec: chosen.windowSec,
                    sampleAgeSec: chosen.sampleAgeSec,
                  },
                  ambushHint,
                  note:
                    '这是**设伏**不是追人：把兵提前放到敌人 leadSeconds 秒后会到的位置等它来。' +
                    'leadSeconds 应约等于**我军赶到那个点的秒数**（骑兵约 6 格/秒），不是敌人到达的秒数。' +
                    '拿点目标去追移动中的敌人会震荡 —— 实测每 35 秒改一次坐标，部队 distHome 在 40~106 之间来回摆，5 分钟没接上。',
                }
              }
            }
          }
        }

        // ---- 组合校验：这几条只有放在一起才看得出来 ----
        if (kind && kind !== 'none' && kind !== 'hold') {
          // targetPlan 是**字符串**（'Attack'/'Defend'/...），所以判断「有没有给」
          // 不能用 Number.isFinite —— 那对任何字符串都是 false，于是这条警告
          // 在每一次给了 plan 的调用里都会误报。实测 2026-11-30 一局里误报了 6 次。
          const planGiven =
            args.targetPlan !== undefined &&
            args.targetPlan !== null &&
            String(args.targetPlan).trim() !== '' &&
            fields.ai_target_plan !== undefined
          if (!planGiven) {
            warnings.push('给了一个非 none 的目标但没给合法的 targetPlan —— 模组会用默认计划，通常想指定。')
          }
          if (kind === 'point' && !Number.isFinite(args.targetLeash)) {
            // 多人局这条不是「建议」，是**必须**：那一支不派生、固定 600，跨图长途会被拽回。
            warnings.push(
              'point 没给 targetLeash —— 脱缰的部队会一直朝那个点走，不会自己回来。' +
                '⚠️ 多人局里这个值不做本地派生、固定 600：跨图长途请显式给，' +
                '否则部队会在途中被拽回（实测 2026-12-01 23:14：给 100、dist≈323、模组改成 524、9 秒后掉线）。',
            )
          }
          if (fields.ai_target_plan === 'Attack' && !Number.isFinite(args.targetRange)) {
            warnings.push('plan=Attack 需要 targetRange（非零），否则 Encounter_Create 会报错。常用 30。')
          }
          if (kind === 'enemy_king') {
            if (!Number.isFinite(args.targetLeash)) {
              warnings.push(
                'enemy_king 强烈建议给 targetLeash ≥ 到国王距离 ×1.5：leash 比目标距离短时，' +
                  '部队走到一半会被拽回，症状是"兵挂上了却不动"。到国王的距离见 state.txt 的 enemyKing= 行。',
              )
            }
            warnings.push(
              '斩首前先看 state.txt 的 enemyKing= 行：not-visible 就打不着；' +
                '还要满足 mil ≥ 敌方 ×1.3，否则是把兵送进塔阵。',
            )
          }
        }
        if (kind === 'none' || kind === 'hold') {
          const leftover = ['ai_target_x', 'ai_target_z', 'ai_target_plan'].filter((k) => fields[k] !== undefined)
          if (leftover.length) {
            warnings.push(`${kind} 模式下 ${leftover.join(', ')} 会被忽略；要完全解除写 kind=none 且不要带坐标。`)
          }
        }

        // ---- 建造评分倍数 ----
        //
        // 这是唯一能触达 AI 建造逻辑的旋钮（eng_143）：姿态决定「打法」，
        // 配比决定「采什么」，而造什么建筑、优先升什么科技，只有这里能调。
        if (args.build && typeof args.build === 'object') {
          for (const [cat, factory] of BUILD_CATEGORIES) {
            if (args.build[cat] === undefined || args.build[cat] === null) continue
            const v = Number(args.build[cat])
            if (!Number.isFinite(v) || v <= 0) {
              errors.push(`build.${cat} = ${args.build[cat]} 非法（必须是 > 0 的倍数）`)
              continue
            }
            if (Math.abs(v - 1) < 0.001) {
              warnings.push(`build.${cat} = ${v} 等于「没意见」，模组会跳过它 —— 想复位就别写这一项。`)
            } else if (v > 3 || v < 0.2) {
              warnings.push(
                `build.${cat} = ${v} 非常极端。实测 1.2~1.5 已经能明显改变建造倾向；` +
                  `过大的倍数会让 AI 疯狂堆这一类，别的全线停摆。`,
              )
            }
            // 提醒倍数是否大到失去了「倍数」的意义：出厂值小的类别（比如
            // expansion_base=80）乘 1.3 只加了 24 点，而 squad 乘 1.3 加了 180。
            // 同一场里两者难度完全不同，这个提示能省一次试错。
            if (v !== 1 && Math.abs(factory * (v - 1)) < 50) {
              warnings.push(
                `build.${cat} 的出厂值只有 ${factory}，乘 ${v} 只改变 ${Math.abs(factory * (v - 1)).toFixed(0)} 点 —— ` +
                  `可能小到观察不出来。这类低权重类别要给更大的倍数才有效。`,
              )
            }
            // player_upgrade 权重 1200 看着最诱人，但它只覆盖 14 个奥斯曼帝王级
            // 独特科技；对其它文明是**空集**，推多高都不会有行为变化。
            // 实测 2026-11-30：连推 1.6/2.5/2.0 三轮，主力升级纹丝不动 ——
            // 那不是「倍数不够」，是类别选错了。
            if (cat === 'player_upgrade') {
              warnings.push(
                'player_upgrade 只覆盖 14 个奥斯曼帝王级独特科技，对其它文明是空集 —— ' +
                  '推多高都不会改变行为。**要让兵种等级升级，用 upgrade(500)。**',
              )
            }
            fields[`ai_build_${cat}`] = v
          }
          const unknown = Object.keys(args.build).filter((k) => BUILD_NAMES.indexOf(k) < 0)
          if (unknown.length) {
            errors.push(
              `build 里不认识的类别：${unknown.join(', ')}。合法值只有：${BUILD_NAMES.join(' / ')}` +
                `（模组只认这些 —— 它按名字查 AI_BUILD_TUNING 表，查不到就静默丢弃。` +
                `另有 weapon / entity / securing_structure 三个键出厂值是 -1 ——` +
                `那表示「这一类没有基数权重」（不是关闭开关），乘上去没意义，所以不暴露。` +
                `另外 player_upgrade 只覆盖 14 个奥斯曼帝王科技，对多数文明是空集；` +
                `要升兵种等级请用 upgrade。`,
            )
          }
        }

        // ---- 能力开关 ----
        //
        // 比建造倍数更细的一层：它不改 AI「想要什么」，而是改它「被允许做什么」。
        // 引擎不收名字，只收 PropertyBagGroup —— 所以模组会先 BP_GetAbilityBlueprint(name)
        // 解析再 Set。名字不在注册表里，模组会打 `[AI] ABILITY ... unknown name`。
        if (args.abilities && typeof args.abilities === 'object') {
          const pairs = []
          for (const [nm, prRaw] of Object.entries(args.abilities)) {
            const pr = Number(prRaw)
            if (!Number.isFinite(pr) || Math.floor(pr) !== pr) {
              errors.push(`abilities.${nm} = ${prRaw} 非法（必须是整数；-1 = 禁用，>0 = 优先级）`)
              continue
            }
            if (pr < 0 && pr !== -1) {
              warnings.push(`abilities.${nm} = ${pr} —— 只有 -1 表示禁用，其它负数没有定义。`)
            }
            if (pr > 2000) {
              warnings.push(
                `abilities.${nm} = ${pr} 远高于出厂 priority 500。除非确定要压过一切，否则别给这么大。`,
              )
            }
            pairs.push(`${nm}:${pr}`)
          }

          if (pairs.length) fields.ai_ability = pairs.join(',')
        }
        // ai_command=<action>:<arg> —— 直接排单，绕开 AI 的评分函数。
        // 与 build/ability/target 同一道多人闸门；模组里也有第二道。
        // ⚠️ 必须在这一层（不在 abilities 的块里）：command 与 abilities 是两个独立参数。
        if (args.command !== undefined && args.command !== null && typeof args.command === "object") {
          const _cAct = String(args.command.action ?? "").trim()
          const _cArg = String(args.command.arg ?? "").trim()
          if (_cAct !== "" && _cArg !== "") fields.ai_command = `${_cAct}:${_cArg}`
        }

        // ---- 确定性应用时刻（apply_at_tick）：这条意图在**哪个 simtick** 生效 ----
        //
        // 这一段回答的不是「写什么」，而是「什么时候应用」。两端内容不同只是表象，机制是
        // 各自在自己的 `_local.tick` 上应用（实测与推导见 APPLY_AT_LEAD_SIMTICK）。
        // 写一个绝对锚点后，模组的门控变成「AI_SimTick() >= 锚点 才应用」，
        // 两端读到的锚点一样 ⇒ **同一个 simtick 上应用同一份内容**。
        //
        // 换算：leadSeconds × 8 = simtick（引擎 8 simtick/秒）；不给就用默认 LEAD。
        // ⚠️ 读不到 simtick 时**不写**这个字段，而且必须说出来 —— 静默跳过是这周反复踩的
        // 坑：模组那边门控恒放行，两端照旧各应用各的，谁也不会报错。
        let applyAt = null
        {
          // 锚点【固定】用默认 LEAD，不接受参数。
          //
          // 为什么不复用 leadSeconds：那个参数的意思是「敌人 N 秒后在哪」
          // （给 point 目标算提前量），跟「这条命令什么时候生效」毫无关系。
          // 共用一个名字会让「设伏 20 秒」顺便把撤兵命令也推迟 20 秒 ——
          // 2026-12-01 子代理交付时主动指出这个语义冲突，当天拆开。
          //
          // 需要自定义锚点的极端情况，直接手写 apply_at_tick（它在白名单里，
          // 工具会原样保留 —— 见 INTENT_KEY_ORDER 旁边那段说明）。
          let simtickNow = null
          let why = null
          let st = null
          try {
            st = parseState(await readFile(path.join(gameDirOf(), 'state.txt'), 'utf8'))
          } catch (e) {
            why = `读不到 state.txt —— ${String(e?.message ?? e)}`
          }
          if (st) {
            if (Number.isFinite(st.simtick)) {
              simtickNow = st.simtick
            } else if (st.raw && st.raw.simtick !== undefined) {
              why = `state.txt 的 simtick='${String(st.raw.simtick).slice(0, 24)}' 不是数字`
            } else {
              why = 'state.txt 里没有 simtick= 行 —— 老版本模组，或这一局还没写出第一拍'
            }
          }
          if (simtickNow !== null) {
            applyAt = {
              simtick: simtickNow,
              leadSimtick: APPLY_AT_LEAD_SIMTICK,
              leadSeconds: APPLY_AT_LEAD_SEC,
              tick: simtickNow + APPLY_AT_LEAD_SIMTICK,
            }
          } else {
            warnings.push(
              `拿不到 simtick（${why}），apply_at_tick 没写，多人局可能因此不同步 —— ` +
                `两端会在各自的 simtick 上应用这条意图（实测就是这么分叉的：` +
                `同一个 simtick=560 上内容不同 → C06T09R09X-01）。` +
                `单机局不受影响。要写锚点，先让模组把 state.txt 写出至少一拍（含 simtick= 行）。`,
            )
          }
        }

        if (errors.length > 0) {
          return { ok: false, errors, warnings, wrote: [] }
        }
        if (Object.keys(fields).length === 0 && stageLines.length === 0) {
          throw new Error('没有任何意图可写 —— 至少给 pose / gather / targetKind / build / stages 之一')
        }
        // 锚点**不算**「一条意图」：光给 leadSeconds 不该算有内容可写，否则会写出一份只有
        // 锚点的文件，把 AI 的意图整份重置成出厂值。所以并进 fields 的动作放在上面那道检查之后。
        //
        // ⚠️ 带 stages 时不能直接用默认锚点 —— 那是个**地板**，会把早于它的段挡住。
        //
        // 模组侧的顺序是「合成在门之前、应用在门之后」（AI_ApplyMultiIntents 约 8308 合成 /
        // 8382 门控）。所以文件写了未来的 apply_at_tick 时，阶段会照常打 `applied`，
        // 但值还没进引擎 —— 而 `ai_stage_1_at` 若早于那个锚点，它就白排了。
        //
        // 实测 2026-12-03：默认 LEAD 是 +80 simtick（10 秒），任何「10 秒内要生效」的段
        // 都会被它吃掉，而且日志看起来一切正常（applied 打了、值没到）。
        //
        // 处置：把锚点压到「所有段的 at 里的最小值」，且不超过默认锚点。
        // 这样既保留多人局的确定性锚点，又不会让段被地板挡住。
        if (applyAt) {
          let tick = applyAt.tick
          let flooredBy = null
          if (stageLines.length > 0) {
            // 从**生成出来的行**里取 at —— 不用 args.stages，因为那还是未校验的原始输入，
            // 而 stageLines 已经是 parseStages 通过校验的产物。
            const ats = []
            for (const ln of stageLines) {
              const m = /^ai_stage_\d+_at=(-?\d+)$/.exec(String(ln).trim())
              if (m) ats.push(Number(m[1]))
            }
            if (ats.length > 0) {
              const earliest = Math.min(...ats)
              if (earliest < tick) {
                flooredBy = earliest
                tick = earliest
              }
            }
          }
          fields.apply_at_tick = tick
          if (flooredBy !== null) {
            warnings.push(
              `锚点被压到 ${flooredBy}（最早那一段的 at），而不是默认的 ${applyAt.tick} —— ` +
                `否则早于 ${applyAt.tick} 的段会被 apply_at_tick 这个「地板」挡住：` +
                `模组的阶段会照常打 applied，但值没进引擎。`,
            )
          }
        }

        // ---- 组装文本（键名与顺序和模组 AI_ParsePlayerIntent 逐字对齐）----
        //
        // ⚠️ 这个工具是**整文件覆盖**，所以白名单之外的行必须在写之前抢救回来
        // （ai_stage_* 时间线 / 节拍三键 / apply_at_tick 全靠 preservedIntentLines）。
        const enable = args.enable === false ? 0 : 1
        const all = Object.assign({ ai_intent_enable: enable }, fields)
        const head = args.reason ? `# [feiyu_intent] ${String(args.reason).replace(/\r?\n/g, ' ')}\n` : ''
        // ★ stages 的行拼在 body 之后：它们的键名是**动态**的（ai_stage_<n>_*），
        // 进不了 INTENT_KEY_ORDER 那张定长白名单。模组逐行解析整份文件、不依赖顺序，
        // 而 ai_stage_1_at 与 ai_stage_1_pose 之间的相对顺序由 parseStages 固定。
        const body = INTENT_KEY_ORDER.filter((k) => all[k] !== undefined)
          .map((k) => `${k}=${all[k]}`)
          .concat(stageLines)
          .join('\n')

        const dryRun = args.dryRun === true
        const wrote = []
        const preservedKeys = [] // 所有玩家合起来：被原样保留的外来键名（去重、保序）
        // 这次被新时间线**替换掉**的旧 ai_stage_* 行数（所有玩家合起来）。
        // 0 且 stageLines 非空 = 文件里本来没有时间线，是纯新增。
        let replacedStageLines = 0
        // `apply_at_tick` 的归属按「这次写不写它」决定（理由见 INTENT_KEY_ORDER 上面的注释）：
        //   · 写了 ⇒ 它在白名单里，文件里同名的那一行被**替换**掉，不会出现两个同名键；
        //   · 没写（拿不到 simtick）⇒ 把它从白名单里去掉，使用者手写的那一行原样保留。
        const keyKnownForKeep =
          fields.apply_at_tick === undefined
            ? INTENT_KEY_ORDER.filter((k) => k !== 'apply_at_tick')
            : INTENT_KEY_ORDER
        // ★ 写时间线时，文件里旧的 ai_stage_* 行必须**被替换**、不是被保留：
        // 整文件覆盖 + 旧行原样保留 ⇒ 同一个 ai_stage_count 出现两次，模组取哪一个看运气。
        // 不传 stages 时这个数组是空的 —— 手写的时间线照旧原样保留，老行为一个字不变。
        const stageKeepPatterns = stageLines.length > 0 ? [/^ai_stage_/] : []
        for (const p of players) {
          const file = path.join(gameDirOf(), `strategy_p${p}.txt`)
          // ---- 先读现有文件：手写的那些键一个都不许丢 ----
          //
          // ★ 2026-12-03: 读失败 ≠ 文件不存在，而这里以前一律 `existing = ''`，
          // 注释还写着「最干净的状态」。对 ENOENT 那句话是对的；对其它 errno
          // （EBUSY / EACCES / EPERM / 杀软瞬时锁文件 / 半截 IO）它是**反的**：
          // 文件就在那儿，里面很可能有指挥官手写的 ai_stage_* 时间线与节拍三键，
          // 而 '' 会让 preservedIntentLines 返回 []，于是整份文件按新 body 重写 ——
          // 「手写的时间线不许丢」这条规则，正好在它唯一有意义的那一次被绕过。
          // 返回体还是一片 ok:true / preserved:[]，跟「文件里本来就没有外来行」
          // 一模一样，调用方无从分辨自己被删了什么。
          //
          // 所以：只有 ENOENT 才当「第一次写」；其它 errno 这一次**一个字节都不写**
          // （连 dryRun 的预览也不给），报错让调用方重试。代价是这一拍命令没生效，
          // 而覆写一次的代价是用户手写的时间线永久消失 —— 选前者。
          let existing = ''
          let existingWasRead = false
          try {
            existing = await readFile(file, 'utf8')
            existingWasRead = true
          } catch (e) {
            if (e && e.code === 'ENOENT') {
              existing = '' // 真的不存在：这次就是第一次写，没有任何东西可丢
            } else {
              errors.push(
                `读不到 strategy_p${p}.txt（${String(e?.message ?? e)}）—— 文件在，但这次没读到。` +
                  `**这一次没有写它**：读不到就分不清哪些行是你手写的，按新内容覆写等于` +
                  `静默删掉你的 ai_stage_* 时间线和节拍三键。` +
                  `请重试（瞬时 IO / 杀软锁文件通常一拍就好）；若一直失败，先手动备份再动它。`,
              )
              continue // 这个玩家一个字节都不写，继续下一个
            }
          }
          const kept = preservedIntentLines(existing, {
            knownKeys: keyKnownForKeep,
            knownPatterns: stageKeepPatterns,
          })
          // ★ 2026-12-04: 保留的段如果早于 apply_at_tick，会被这个「地板」挡住 ——
          // 而上面那个自动压锚点的逻辑**看不到它们**：它跑在读这个文件之前，
          // 只看 args.stages 生成的 stageLines。
          //
          // 实测 2026-12-04 单人局：写 build 时文件里还留着 at=640/720 的两段，
          // 而新的锚点是 1160 ⇒ 两段都在地板之下。这一次无害（它们早已发射完），
          // 但**如果保留的是未来的段，那个段就永远不会进引擎，而日志照样打 applied**。
          //
          // 不自动改（那要按玩家分别重算 body 和锚点，容易改错），但必须说出来。
          if (stageLines.length === 0 && fields.apply_at_tick !== undefined) {
            const keptAts = []
            for (const x of kept) {
              const m = /^[ \t]*ai_stage_\d+_at=(-?\d+)\s*$/.exec(String(x.line))
              if (m) keptAts.push(Number(m[1]))
            }
            if (keptAts.length > 0) {
              const earliest = Math.min(...keptAts)
              if (earliest < Number(fields.apply_at_tick)) {
                warnings.push(
                  `strategy_p${p}.txt 里保留了 ${keptAts.length} 段分阶段意图，最早一段 at=${earliest}，` +
                    `而这次写的 apply_at_tick=${fields.apply_at_tick} 比它晚 —— ` +
                    `**那一段会被这个「地板」挡住**（模组的阶段会照常打 applied，但值不进引擎）。` +
                    `这次如果是有意不动时间线、且那些段早已发射完，可以忽略；` +
                    `要改时间线就把它一起放进 stages 参数，让工具统一算锚点。`,
                )
              }
            }
          }
          // 数一下旧文件里有多少行 ai_stage_*（只在这次真的重写时间线时才有意义）：
          // 不报这个数，调用方就分不清「覆盖掉了别人的时间线」和「这里本来就没有」。
          if (stageLines.length > 0) {
            replacedStageLines += (String(existing).match(/^[ \t]*ai_stage_/gm) || []).length
          }
          const extra = kept.map((x) => x.line)
          const keptKeys = [...new Set(kept.map((x) => x.key).filter(Boolean))]
          const keptComments = kept.filter((x) => x.key === null).length
          // 顺序：head → body → 保留行（保持它们在原文件里的相对顺序）。
          // ai_stage_N_at 这种**不能打乱**的东西就在保留段里，它自己内部的顺序不变。
          const text = head + body + (extra.length ? '\n' + extra.join('\n') : '') + '\n'
          const entry = {
            player: p,
            file,
            bytes: Buffer.byteLength(text, 'utf8'),
            text,
            // ★ 2026-12-03: 这一份的旧内容究竟读到没有 —— 就是为了消掉
            // 「preserved:[] 到底是没东西可留、还是根本没读到」这个歧义。
            // true = 读到了，preservedKeys 是对着真实旧文件算出来的；
            // false = 文件本来不存在（ENOENT），preserved 为空是真的没有东西可丢。
            // 「文件在但没读到」走不到这里：那种情况上面已经报错 + continue，一个字没写。
            existingWasRead,
            // 让调用方一眼看见「你手写的还在」—— 键名清单 + 注释/其它行数。
            preservedKeys: keptKeys,
            preservedCommentLines: keptComments,
          }
          for (const k of keptKeys) if (preservedKeys.indexOf(k) < 0) preservedKeys.push(k)
          if (dryRun) {
            wrote.push({ ...entry, dryRun: true })
            continue
          }
          try {
            await writeFile(file, text, 'utf8')
            wrote.push(entry)
          } catch (e) {
            errors.push(`写 strategy_p${p}.txt 失败：${String(e && e.message ? e.message : e)}`)
          }
        }

        // 锚点这一行必须出现在 note 里：只看 fields 看不出「这是多久以后生效」，
        // 而「多久以后」正是这个字段的全部意义。
        const noteAnchor = applyAt
          ? `本次写入 \`apply_at_tick=${applyAt.tick}\`（约 ${applyAt.leadSeconds} 秒后生效）` +
            `—— 多人局靠它保证两端同步。\n`
          : ''

        return {
          ok: errors.length === 0,
          dryRun,
          players,
          fields: all,
          wrote,
          // 被原样保留（不是本工具写的）的键名。手写的时间线 / 节拍键就靠这一行确认。
          preserved: preservedKeys,
          // ★ 2026-12-03: 把 `preserved: []` 的歧义消掉。
          //
          // 只有这个字段为 true，preserved 才是「对着真实旧文件算出来的」：
          //   · ok:true  + existingWasRead:true  → 旧文件读到了，preserved 空 = 里面确实没有外来行
          //   · ok:true  + existingWasRead:false → 这些文件是**新建**的（ENOENT），没东西可丢
          //   · ok:false                         → 有文件读不到，那几份**一个字都没写**（见 errors）
          // 以前第三种会和第二种一样表现成 ok:true / preserved:[]，调用方看不出自己被删了什么。
          // 逐份的真相在 wrote[].existingWasRead 里；这里给的是整体口径（全部读到才为 true）。
          existingWasRead: wrote.length > 0 && wrote.every((w) => w.existingWasRead === true),
          warnings,
          errors,
          // 提前量的完整推导记录（不给 leadSeconds 时这个字段不出现）。
          // 人肉复盘全靠 input / derived / leadSeconds / sample 四段：能看出「用了哪次采样、
          // 多大的提前量、把哪个坐标改成了什么」。
          ...(leadInfo ? { lead: leadInfo } : {}),
          // 确定性锚点的推导记录（拿不到 simtick 时这个字段不出现，warning 里会说为什么）。
          // 复盘时要能回答「simtick 那一刻读到多少、往前推了多少」。
          ...(applyAt ? { applyAtTick: applyAt } : {}),
          // 分阶段意图的展开记录（不传 stages 时这个字段不出现）。
          // lines 就是写进文件的那几行原文 —— 和模组 scarlog 里的 [AI] STAGE 行逐字对得上。
          ...(stageLines.length > 0
            ? {
                stages: {
                  count: stageParsed.count,
                  lines: stageLines,
                  keysByStage: stageParsed.keysByStage,
                  // 旧的 ai_stage_* 行被本次时间线替换掉多少（0 = 纯新增）
                  replacedStageLines,
                  // 这三族在多人局会被闸门拒；传出来＝本次调用踩到了哪几段
                  gatedBy: {
                    build: stageParsed.needs.build,
                    ability: stageParsed.needs.ability,
                    target: stageParsed.needs.target,
                  },
                },
              }
            : {}),
          note:
            noteAnchor +
            '已写入。模组每拍重载一次意图（1 拍 = 5 秒，单人默认；多人 2 拍 = 10 秒），' +
            '所以这次改动最迟约 5~10 秒后生效；想确认是否真的应用，看 scarlog 的 MI APPLIED 行。' +
            (stageLines.length > 0
              ? `\n这次还写了 ${stageParsed.count} 段分阶段意图（ai_stage_* 共 ${stageLines.length} 行）。` +
                `at 是**模拟 tick** 不是秒：引擎 ${SIMTICK_PER_SEC} simtick/秒，400 ≈ 开局后 50 秒，` +
                `起点是 state.txt 的 simtick。` +
                `模组按**序号**叠加、后一段赢，到点才应用 —— 到之前文件里只有扁平的 pose/gather 在生效。` +
                `确认方式：scarlog 里 \`[AI] STAGE pN timeline=N stage(s) registered\` 是注册成功，` +
                `\`[AI] STAGE pN stage=n at=... applied_at=...\` 是某一段真的触发了（带 EXPIRED 表示已经过时、` +
                `仍被立即应用）；只有注册行没有触发行 = 时刻还没到（或 at 写进了未来很远）。` +
                (replacedStageLines > 0
                  ? `\n⚠️ 文件里原有的 ${replacedStageLines} 行 ai_stage_* 已被本次时间线**替换**` +
                    `（不是保留）—— 时间线是「这次传什么就有什么」，和扁平键同一条规矩。` +
                    `不想动它就别传 stages。`
                  : '')
              : '') +
            (preservedKeys.length
              ? `\n文件里**不属于本工具白名单**的键已原样保留（见 preserved）：${preservedKeys.join(', ')}。` +
                `手写的时间线 / 节拍键不受影响。` +
                `\n⚠️ 反过来仍然成立：白名单里的扁平键（ai_pose / ai_gather_* / ai_target_* …）` +
                `**本次没传的会被清掉**（模组按整份文件重建意图表，缺的键回落到出厂值）。` +
                `要保住某个扁平键，就在这次调用里把它一起传进来。`
              : '') +
            // 新建文件也要说出来：否则 preserved:[] 看着像「什么都没保住」。
            (errors.length === 0 && wrote.length > 0 && wrote.every((w) => w.existingWasRead === false)
              ? `\n说明：这份意图文件这次是**新建**的（existingWasRead=false）——` +
                `preserved 为空是「本来就没有东西可留」，不是被抹掉了。`
              : ''),
        }
      },
    }),
  )

  // ---------------------------------------------------------------- 编队指挥（已移除）
  //
  // 这里原本注册了 feiyu_squad —— 一条按「粒度」命名的细路径：直接点名一个编队，
  // 下 9 个动词（move / attackmove / attackpos / attack / hold / retreat / stance / stop /
  // gather，另有 clear），写成 userdata:orders_p<N>.txt，由模组的 AI_ReadOrders 每 2 拍读一次、
  // AI_ExecOrder 执行，最终落在引擎的 LocalCommand_* 上。
  //
  // 2026-12-01 双面镜像局对照实验（两轮独立验证）证伪了它：
  //   Encounter 钉住时（TGT p1 -> point|0,0|Defend|246）
  //     步骤2  move       distHome 31 -> 23        ← 被钉住，动不了
  //     步骤3  freemove   distHome 23 -> 33 -> 32  ← 仍然卡住
  //     AIPlayer_RemoveSquadHomebase: pcall=true ret=nil aip=true  ← 调用成功但无效
  //   无 Encounter 时
  //     move 到 (150,150)  distHome 17 -> 41 -> 79  ← 能动
  //   ⇒ LocalCommand_* 压不过内置 AI 自己的 Encounter。它只在「这个 AI 没有 Encounter 管这些兵」
  //     那个我们控制不了的窗口里有效。
  //
  // 模组侧（v16）已经把整条 ORDER CHANNEL 摘掉了（AI_ExecOrder / AI_ReadOrders / AI_CanCommand
  // 和全部 9 个动词都不存在了），所以这个工具写下去的文件没人读。
  // 继续留着是最坏的状态：工具说成功，实际什么都不发生。
  //
  // ⇒ 现在只有一条通道：feiyu_intent —— 它落到引擎的 Encounter 上，是 AI 自己的任务系统，
  // 不会被夺回。所有指挥（包括「撤兵」「守这个点」「打这个坐标」）都走它。
  // 不要再把这条通道加回来，也不要再对指挥官说「细路径」「快路径」。


  ctx.tools.register(
    defineTool({
      name: 'feiyu_curate',
      description:
        '汇总一局结束后的战报，供调用者提炼战法。返回每份战报的紧凑预览，以及当前战法库容量上限还剩多少余地。',
      output: jsonOutput(),
      parameters: {
        matchId: { type: 'string', required: true, description: '战报目录名（位于配置的战报目录下）。' },
        limit: { type: 'number', description: '最多返回几份，默认 40。' },
      },
      async execute(args, exec) {
        remember(exec)
        const base = reportsDirOf()
        if (!base) throw new Error('reportsDir 未配置')
        const dir = path.join(base, args.matchId)
        let entries = []
        try {
          entries = await readdir(dir)
        } catch {
          return { ok: false, reason: '没有这个战报目录', dir }
        }
        const files = entries.filter((f) => f.endsWith('.json') || f.endsWith('.txt')).sort()
        const picked = files.slice(0, args.limit || 40)
        const reports = []
        for (const f of picked) {
          const full = path.join(dir, f)
          const st = await stat(full)
          const text = await readFile(full, 'utf8')
          reports.push({
            file: f,
            bytes: st.size,
            preview: text.length > 1200 ? text.slice(0, 1200) + '…[已截断]' : text,
          })
        }
        return {
          ok: true,
          dir,
          total: files.length,
          returned: reports.length,
          maxStrategyLessons: pick(config, 'maxStrategyLessons'),
          reports,
        }
      },
    }),
  )

  // ---------------------------------------------------------------- 战法库随时检索
  //
  // 开局注入的 12 条只是「起手包」：一局 45 分钟里局势会变好几次，而 58 条的库里
  // 大多数条目按开局那套情境根本轮不到。这个工具让参谋在**打的过程中**按当前战况
  // 重查，也允许它们用自己的判断指定 situation，或按 keyword 做全文搜索。
  // ---------------------------------------------------------------- 战法库淘汰
  //
  // 战法库只进不出，而注入位有限（开局 12 条 + 检索 8 条）。库越长，单条被用到的
  // 概率越低 —— 这是反比关系，靠"多写点"解决不了。
  //
  // 但**哪条该退休是判断问题，不能自动决定**（eng_180）。所以这个工具只做两件事：
  //   ① 把「可能该退休」的条目连同理由列出来，让人/agent 自己看
  //   ② 按你的决定打 retired 标记（不删除，随时可复活）
  //
  // 判据全部来自数据，不来自口味：
  //   · hits —— 被开局起手包选中过几次（feiyu_mission 每局给选中的 12 条 +1）
  //   · confidence —— 提炼时就标了的把握程度
  //   · tags.situation —— 同一情境下的重复条目
  //
  // ⚠️ 一个必须说清的偏差：hits 只统计「被开局起手包选中」，而每局只取 12 条。
  // 所以 hits=0 不等于「这条没用」，可能只是最近几局的局势用不上它。
  // 数据不够时工具会明说「还没到能判断的时候」，而不是硬给结论。
  ctx.tools.register(
    defineTool({
      name: 'feiyu_prune',
      description:
        '战法库淘汰辅助：列出「可能该退休」的条目并给出数据依据，或按你的决定打 retired 标记。' +
        '默认 dryRun=true 只报告不改。retired 是可逆标记，不会删除条目。' +
        '⚠️ 它不会替你做决定 —— 哪条该退休是判断问题。',
      output: jsonOutput(),
      parameters: {
        dryRun: { type: 'boolean', description: 'true（默认）= 只报告；false = 真的给 candidates 打 retired 标记。' },
        minMatches: {
          type: 'number',
          description: '数据充分性门槛：至少观察到几局的开局注入才允许给结论。默认 3。',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'dryRun=false 时只处理这些 id（不给 = 处理全部 candidates）。',
        },
        revive: {
          type: 'array',
          items: { type: 'string' },
          description: '要复活的 id：把它们身上的 retired 去掉。',
        },
        listBackups: {
          type: 'boolean',
          description: '只列备份：滚动镜像 + 历史快照（含大小与时间）。',
        },
        restore: {
          type: 'string',
          description:
            '恢复战法库：传 "backup" 用滚动镜像，或传一个历史快照名（如 20261130-190000）。' +
            '恢复前会先把**当前**库备份一次，所以恢复本身也可逆。',
        },
      },
      async execute(args, exec) {
        const libPath = doctrineLibOf()
        let raw
        let preText = ''
        try {
          preText = await readFile(libPath, 'utf8')
          raw = JSON.parse(preText)
        } catch (e) {
          throw new Error(`读不到战法库（${libPath}）：${String(e?.message ?? e)}`)
        }
        const all = Array.isArray(raw.lessons) ? raw.lessons : []
        if (all.length === 0) throw new Error('战法库是空的')

        // ---- 备份：列清单 / 恢复 ----
        //
        // 这两个动作放在最前面，因为它们不该被淘汰逻辑干扰。
        // 恢复前会先把当前库备份一次，所以「恢复」本身也是可逆的 ——
        // 万一你恢复了错的那份，还能再回去。
        const dir = path.dirname(libPath)
        const baseName = path.basename(libPath).replace(/\.json$/i, '')
        const rollingPath = path.join(dir, baseName + '.backup.json')
        const histDir = path.join(dir, baseName + '.history')

        if (args.listBackups === true) {
          const out = { ok: true, library: libPath, rolling: null, history: [] }
          try {
            const st = await stat(rollingPath)
            out.rolling = { path: rollingPath, bytes: st.size, at: st.mtime.toISOString() }
          } catch {
            out.rolling = null
          }
          try {
            const files = (await readdir(histDir)).filter((f) => /\.json$/i.test(f)).sort().reverse()
            for (const f of files) {
              const st = await stat(path.join(histDir, f))
              out.history.push({ name: f.replace(/\.json$/i, ''), bytes: st.size, at: st.mtime.toISOString() })
            }
          } catch {
            /* 没有历史目录 = 从没写过 */
          }
          out.note =
            '滚动镜像是「最后一次写之前」的状态；history 是同一内容按时间留档，保留最近 20 份。' +
            '两者都不参与检索，只是保险。'
          return out
        }

        if (args.restore !== undefined && args.restore !== null && args.restore !== '') {
          const want = String(args.restore)
          const src = want === 'backup' ? rollingPath : path.join(histDir, want.replace(/\.json$/i, '') + '.json')
          const restoredText = await readFile(src, 'utf8').catch(() => null)
          if (restoredText === null) {
            throw new Error(`找不到备份：${src}（先 listBackups:true 看看有哪些）`)
          }
          // 先校验再覆盖 —— 备份本身也可能是坏的
          let parsed
          try {
            parsed = JSON.parse(restoredText.replace(/^\uFEFF/, ''))
          } catch (e) {
            throw new Error(`备份文件本身不是合法 JSON（${src}）：${String(e?.message ?? e)}`)
          }
          const n = Array.isArray(parsed.lessons) ? parsed.lessons.length : 0
          if (args.dryRun !== false) {
            return {
              ok: true,
              dryRun: true,
              wouldRestoreFrom: src,
              entries: n,
              note: 'dryRun=true，没有真的覆盖。要真恢复传 dryRun:false。',
            }
          }
          // 覆盖前先把当前状态也备份一次。★ 2026-12-03: 这一步可能悄悄失败（磁盘满 /
          // 目录只读），所以要看 backupDoctrineLib 的回报再决定 note 怎么写 ——
          // 「反悔可以再恢复一次」这句是承诺，不能凭意图写。
          const backup = await backupDoctrineLib(preText)
          await writeFile(libPath, restoredText, 'utf8')
          return {
            ok: true,
            restoredFrom: src,
            entries: n,
            previous: all.length,
            backupOk: backup.ok,
            backup,
            note:
              `已用备份覆盖战法库（${all.length} → ${n} 条）。` +
              (backup.ok
                ? backup.unchanged
                  ? `覆盖前的状态没变，滚动镜像里就是它（${backup.rolling}），反悔可以再恢复一次。`
                  : `覆盖前的那份也备份了（${backup.rolling}），反悔可以再恢复一次。`
                : backup.rollingOk
                  ? `⚠️ 覆盖前的备份**只做成一半**（${backup.error}）：滚动镜像 ${backup.rolling} 是新的，` +
                    `但 history 快照没留。要回滚就趁下一次写入覆盖镜像之前 restore:"backup"。`
                  : `⚠️ 覆盖前的备份**失败**（${backup.error}），镜像 ${backup.rolling} 没有写进去 —— ` +
                    `这次恢复**不可逆**，别再指望「再恢复一次」。`),
          }
        }

        const retired = all.filter((l) => l.retired === true)
        const active = all.filter((l) => l.retired !== true)

        // ---- 复活：优先级最高，先做 ----
        const revive = Array.isArray(args.revive) ? args.revive.map(String) : []
        if (revive.length > 0 && args.dryRun === false) {
          let n = 0
          for (const l of all) {
            if (revive.includes(String(l.id)) && l.retired === true) {
              delete l.retired
              delete l.retiredAt
              delete l.retiredReason
              n++
            }
          }
          if (n > 0) {
            raw.lessons = all
            await backupDoctrineLib(preText)
            await writeFile(libPath, JSON.stringify(raw, null, 2), 'utf8')
          }
          return { ok: true, revived: n, note: `已复活 ${n} 条` }
        }

        // ---- 数据充分性 ----
        //
        // 用「见过的不同 lastHitMatch 数量」当作跑了几局的代理指标。
        // 一局都没跑过时 hits 全是 undefined，此时给淘汰建议就是瞎猜。
        const matches = new Set()
        for (const l of all) if (l.lastHitMatch) matches.add(String(l.lastHitMatch))
        const matchesObserved = matches.size
        const minMatches = Number.isFinite(args.minMatches) ? Number(args.minMatches) : 3
        const enough = matchesObserved >= minMatches

        // ---- 候选规则 ----
        const cands = []
        const bySituation = new Map()
        for (const l of active) {
          const sit = String((l.tags && l.tags.situation) || '').toLowerCase()
          if (sit) {
            if (!bySituation.has(sit)) bySituation.set(sit, [])
            bySituation.get(sit).push(l)
          }
        }

        for (const l of active) {
          const hits = Number(l.hits) || 0
          const conf = String(l.confidence || '').toLowerCase()
          const reasons = []

          // ① 从未被选中（需要数据充分才有意义）
          if (enough && hits === 0) {
            reasons.push(`从未被开局起手包选中（已观察 ${matchesObserved} 局）`)
          }

          // ② 低置信 —— 提炼时就没什么把握
          if (conf === 'low') {
            reasons.push('confidence=low（提炼时就低把握）')
          }

          // ③ 同情境重复：同 situation 下有多条，且都不是 high，留最新的
          const sit = String((l.tags && l.tags.situation) || '').toLowerCase()
          if (sit && bySituation.has(sit)) {
            const group = bySituation.get(sit)
            if (group.length > 1) {
              const maxSeq = Math.max(...group.map((x) => Number(x.seq) || 0))
              const mine = Number(l.seq) || 0
              if (mine < maxSeq && conf !== 'high' && hits === 0) {
                reasons.push(`同情境「${sit}」下有 ${group.length} 条，这条更旧且从未命中`)
              }
            }
          }

          if (reasons.length > 0) {
            cands.push({
              id: String(l.id),
              claim: String(l.claim || '').slice(0, 60),
              confidence: conf || '?',
              hits,
              lastHitMatch: l.lastHitMatch || null,
              reasons,
            })
          }
        }

        // 请求了哪些 id —— 不管后面走不走写入分支，都要先拿到，才能算出「哪些 id
        // 根本不在候选里」。
        const only = Array.isArray(args.ids) ? args.ids.map(String) : null
        const applied = []
        if (args.dryRun === false && cands.length > 0) {
          const picked = only ? cands.filter((c) => only.includes(c.id)) : cands
          const stamp = new Date().toISOString().slice(0, 10)
          for (const c of picked) {
            const l = all.find((x) => String(x.id) === c.id)
            if (!l) continue
            l.retired = true
            l.retiredAt = stamp
            l.retiredReason = c.reasons.join('；')
            applied.push(c.id)
          }
          if (applied.length > 0) {
            raw.lessons = all
            raw._meta = raw._meta || {}
            raw._meta.retired = all.filter((x) => x.retired === true).length
            await backupDoctrineLib(preText)
            await writeFile(libPath, JSON.stringify(raw, null, 2), 'utf8')
          }
        }

        // ★ 2026-12-03: ids 拼错（dryRun:false, ids:['str_999']）原来照样走到底 ——
        // picked 一个都没命中、applied 为空，返回体却仍是 ok:true，调用方以为标记过了，
        // 库里一个字没改。所以把「请求了但不在 candidates 里」的 id 单独列出来，
        // 且这种情况必须 ok:false —— 失败不能长得像成功。
        const requested = only ? [...new Set(only)] : []
        const notFound = requested.filter((id) => !cands.some((c) => c.id === id))
        const ok = !(notFound.length > 0 && applied.length === 0)

        const out = {
          ok,
          dryRun: args.dryRun !== false,
          library: all.length,
          active: active.length,
          retired: retired.length,
          matchesObserved,
          dataSufficient: enough,
          note: enough
            ? `已观察到 ${matchesObserved} 局的开局注入，可以看候选了。`
            : `只观察到 ${matchesObserved} 局，少于 ${minMatches} 局 —— 数据还不够判断，「从未命中」现在多半只是「最近局势用不上」。建议先多打几局。`,
          candidates: cands,
          applied,
          // 空数组 = 请求的 id 全部命中候选（或根本没给 ids）。
          notFound,
          reminder:
            'retired 是可逆标记（不删除条目）。复活：feiyu_prune({ dryRun:false, revive:["str_0xx"] })。' +
            '判断理由要由你自己给 —— 这个工具只提供数据，不替你决定。',
        }
        if (!ok) {
          out.error =
            `这些 id 不在候选里：${notFound.join(', ')} —— 库里一个字都没改。` +
            `能打的 id 见 candidates[].id（通常是 str_ 后面的数字写错了）；先 dryRun=true 看一眼再打。`
        }
        return out
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'feiyu_doctrine',
      description:
        '按当前战况检索战法库（随时可调，不占开局注入位）。默认用 state.txt 推导的情境检索，' +
        '也可以传 situation 补充局势，或用 keyword 在战法正文里全文搜索。返回按相关度排序的战法，' +
        '含 id / score / confidence / lesson / tags。',
      output: jsonOutput(),
      parameters: {
        situation: {
          type: 'array',
          items: { type: 'string' },
          description:
            '调用方自己判断的局势标签（如 regicide / wood_short）。会与 state.txt 推导出的情境合并去重。',
        },
        keyword: {
          type: 'string',
          description:
            '关键词模式：在 lesson 正文里做大小写不敏感的全文匹配，命中按置信度 + 新近排序；此模式不看 situation。',
        },
        // ★ 2026-12-03: 同 feiyu_status —— 参谋拿这个工具按战况重查战法，默认查到的
        // 是锚点 AI（relation=ours）的时代/资源档。指挥的不是锚点那个 AI 时，检索用的
        // 局势就与 feiyu_mission 开局按 players[0] 算的那套对不上。只加可选入参。
        player: {
          type: 'number',
          description:
            '要按谁的视角检索（可选，引擎玩家编号 1-8）。不传时按 state.txt 里 relation=ours 的那个玩家推导情境 —— 那是模组的锚点 AI（本机托管、被指挥的那个），人类在文件里是 ally-human / enemy-human；' +
            '指挥的不是锚点 AI、或者想看人类盟友的资源档，就传它 —— 它同时决定 situations 与 civ/phase 用的是谁。',
        },
        limit: { type: 'number', description: '最多返回几条，默认 8，上限 20。' },
      },
      // 刻意不调 remember(exec)：参谋会频繁调它，若把 lastSession 记成子代理会话，
      // 下一局的自动唤醒就会投进一个已结束的参谋会话里。
      async execute(args) {
        // 读库失败不抛错：空库/坏库都还能按常识打，但**坏库必须说出来**（见 note）。
        const lib = await readDoctrineLib(doctrineLibOf())
        const lessons = lib.lessons
        const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit) || 8)))
        // 读 state.txt 失败不是错误：这时只用调用方给的 situation 检索。
        let usedState = false
        let situations = []
        let ours = null
        // ★ 2026-12-03: 传了 player 就按你指定的那个玩家算（默认仍是 state.ours —— 模组
        // 的锚点 AI）。`ours` 必须跟着一起换：civ / phase 打分用的是它，只换 situations
        // 会把「指定玩家的局势 + 锚点 AI 的文明/时代」拼进同一份 ctx，检索照样选错战法。
        const viewPlayer = Number.isFinite(Number(args.player)) ? Number(args.player) : undefined
        try {
          const state = parseState(await readFile(path.join(gameDirOf(), 'state.txt'), 'utf8'), {
            playerIndex: viewPlayer,
          })
          situations = deriveSituations(state, viewPlayer)
          ours =
            (viewPlayer !== undefined
              ? (Array.isArray(state.players) ? state.players : []).find((x) => x.player === viewPlayer)
              : null) ||
            state.ours ||
            null
          usedState = true
        } catch {
          usedState = false
          situations = []
        }
        const asked = (Array.isArray(args.situation) ? args.situation : args.situation ? [args.situation] : [])
          .map((s) => String(s).trim())
          .filter(Boolean)
        situations = [...new Set([...situations, ...asked])]

        // 关键词模式：只按「置信度 + 新近」排序，不看 situation —— 调用方说的是
        // 「我记得库里有讲这个的」，这时局势匹配是噪声，会把命中的条目挤下去。
        const keyword = String(args.keyword || '').trim()
        if (keyword) {
          const kw = keyword.toLowerCase()
          const hits = lessons
            .filter((l) => String(l.lesson || '').toLowerCase().includes(kw))
            .map((l) => {
              const conf = String(l.confidence || '').toLowerCase()
              const seqNum =
                Number(l.seq) > 0 ? Number(l.seq) : Number((String(l.id || '').match(/(\d+)/) || [])[1] || 0)
              const score = (conf === 'high' ? 1.5 : conf === 'medium' ? 0.6 : 0) + Math.min(1.0, seqNum / 100)
              return Object.assign({}, l, { score })
            })
            .sort((a, b) => b.score - a.score || (b.seq || 0) - (a.seq || 0))
          const picked = hits.slice(0, limit)
          return {
            ok: true,
            library: lessons.length,
            // ★ 2026-12-03: 坏库和空库必须能分开看。以前两者都只体现成 library=0，
            // 于是「战法库被改坏了」这行字在输出里根本不存在，参谋会照常按常识打。
            libraryError: lib.error || null,
            // 关键词模式没有用到情境，就不假装用到了。
            situation: [],
            usedState,
            picked: picked.map((x) => ({
              id: x.id,
              score: Number(x.score.toFixed(1)),
              confidence: x.confidence,
              lesson: x.lesson,
              tags: x.tags,
            })),
            note: lib.error
              ? `${lib.error} —— 关键词没得搜，先修 ${doctrineLibOf()}，别当成「库里没这条」。`
              : hits.length === 0
                ? `关键词「${keyword}」在 ${lessons.length} 条战法正文里没有命中（关键词模式不看 situation）。`
                : `关键词模式：全文匹配「${keyword}」命中 ${hits.length} 条，按置信度 + 新近排序取前 ${picked.length} 条（不看 situation）。`,
          }
        }

        // 情境模式：与开局注入共用 selectDoctrine，同样的 civ / phase / situation / role
        // 打分（role 传全员，任何岗位都能查）。
        const phase = ours && Number(ours.age) >= 4 ? 'late' : ours && Number(ours.age) >= 2 ? 'feudal' : 'opening'
        const ctx = {
          civ: ours ? String(ours.civ || '') : '',
          phase,
          situation: situations,
          role: ['arbiter', 'war', 'dev', 'audit'],
        }
        const picked = selectDoctrine(lessons, ctx).slice(0, limit)
        return {
          ok: true,
          library: lessons.length,
          situation: situations,
          usedState,
          picked: picked.map((x) => ({
            id: x.id,
            score: Number(x.score.toFixed(1)),
            confidence: x.confidence,
            lesson: x.lesson,
            tags: x.tags,
          })),
          libraryError: lib.error || null,
          note: lib.error
            ? `${lib.error} —— 这一局只能按基本常识打。先修 ${doctrineLibOf()}` +
              `（多半是 JSON 坏了：尾逗号 / 引号 / 编码），别当成「还没攒过战法」。`
            : lessons.length
              ? `情境模式：按 ${situations.join(',') || '无情境'} 打分，从 ${lessons.length} 条里取分数最高的 ${picked.length} 条（与开局注入同一套 selectDoctrine）。`
              : '战法库是空的（文件不存在，从没攒过战法）—— 按基本常识打，并在本局结束后总结可复用的战法。',
        }
      },
    }),
  )

  // ---------------------------------------------------------------- 内置唤醒（通道 B）
  // 插件自己盯着 feiyu_wake.txt，发现新对局就通过 sessionController.prompt(mode:'queue')
  // 把消息投进**设置页勾选的会话**。空则回退到最近调用过 feiyu_* 的会话。
  //
  // 为什么需要显式指定会话：对局开始时唤醒消息必须有一个确定的接收者，
  // 否则「游戏开了，谁接指令」就没有答案。
  const pollSec = Number(pick(config, 'wakePollSec'))
  if (pollSec > 0) {
    const wakePath = path.join(gameDirOf(), 'feiyu_wake.txt')
    const markerPath = path.join(gameDirOf(), '.feiyu_wake.seen')
    let seenTick = 0
    const boot = async () => {
      try {
        const raw = (await readFile(markerPath, 'utf8')).trim()
        if (/^\d+$/.test(raw)) seenTick = Number(raw)
      } catch {
        /* 首次运行：没有 marker，把当前既有文件记为已看过，避免启动就误唤醒 */
        try {
          const st = await stat(wakePath)
          seenTick = st.mtimeMs * 1e4
        } catch {
          seenTick = 0
        }
      }
    }
    // 用 Node 原生定时器，而不是 ctx.setInterval：后者是 timer 服务的 mixin
    // （@deepseek-ai/cordis-plugin-timer），cordis 4.x 起访问未 inject 的服务属性会抛
    // `cannot get property "setInterval" without inject`，而这是 apply 阶段，会导致
    // dsh 整个 `fatal load failure` 直接退出（启动器表现为「服务进程意外退出」）。
    // 原生定时器没有这个依赖，生命周期交给下面的 dispose 事件。
    //
    // dispose 必须在 apply 里**同步**注册：boot() 是异步的，等它 resolve 时 fiber 可能
    // 已经失活（例如 dsh --help 这种启动后立刻退出的场景），那时再 ctx.on() 会抛
    // `cannot create effect on inactive context`。所以先记一个 disposed 标记再兜住。
    let stop = null
    let disposed = false
    ctx.on('dispose', () => {
      disposed = true
      if (stop) clearInterval(stop)
    })
    boot().then(() => {
      if (disposed) return
      stop = setInterval(async () => {
        try {
          const st = await stat(wakePath)
          const tick = Math.round(st.mtimeMs * 1e4)
          if (tick <= seenTick) return
          seenTick = tick
          const body = await readFile(wakePath, 'utf8')
          if (!body || !body.includes('status=')) return
          if (!body.includes('status=starting')) return

          const wt = wakeTargets()
          if (wt.list.length === 0) return
          const sc = ctx.get('sessionController')
          if (!sc?.prompt) return

          // ★ 2026-12-03: 唤醒提示也要分单机 / 多人。
          //
          // 之前这段是写死的，而且带着一句已经撤回的假声明：
          //   'canCommand=true → 照常指挥（哪怕 aiHostedLocally=false，
          //    那是多人下靠引擎广播指挥，正常）'
          // 广播是死的（GE_BroadcastMessage 从不对模组派发），
          // 而新会话被唤醒时读到这句会直接去指挥一个它碰不到的 AI。
          //
          // feiyu_wake.txt 里没有 sync= 行，所以要另读一次 state.txt。
          let wakeMode = 'unknown'
          try {
            const st0 = parseState(await readFile(path.join(gameDirOf(), 'state.txt'), 'utf8'))
            if (st0.multiplayer === true) wakeMode = 'multiplayer'
            else if (st0.multiplayer === false && st0.complete === true) wakeMode = 'single'
          } catch {
            /* 读不到就按 unknown 处理：下面的文案会两条都写清 */
          }

          const text =
            '【大肥鱼 · 对局开始｜自动唤醒】\n' +
            body.trim() +
            '\n\n【本局模式】' +
            (wakeMode === 'multiplayer'
              ? '多人局。本机只能指挥【本机托管】的那个 AI。'
              : wakeMode === 'single'
                ? '单人局。没有对端，全部动词可用。'
                : '读不出是单机还是多人（state.txt 没读全）—— 下面两种情况都写了，自己对。') +
            '\n\n【你要做的】\n' +
            '① 调 feiyu_status 读实时战况。重点看 commandSlots / commandPlayers：\n' +
            '   那是大厅里设为「接管」的栏位，也就是**本局归你指挥的全部 AI**。\n' +
            '   ⚠️ 但本机只能指挥【本机托管】的那一个 —— \n' +
            '   其它栏位即使被设为接管，若它由另一台机器托管，你也碰不到它。\n' +
            '   以日志里的 MI skip pN (no AIPlayer handle) 为准：那一行说的就是「这个我碰不到」。\n' +
            '② 用 write 工具写 feiyu_ack.txt 完成握手（内容：ack=1 与你的会话 id）。\n' +
            '③ 调 feiyu_mission，players 只传**本机真正能指挥的**引擎编号。\n' +
            '   判据：feiyu_status 的 canCommand 必须为 true。\n' +
            '   它会为这些槽位写意图文件，并把其它槽位置为禁用。\n' +
            '\n【背景】这是《帝国时代 IV》的 AI 指挥系统。\n' +
            // ★ 2026-12-03 实测：这份唤醒文件是 tick=4 写的快照，上面那行 aip= 可能已经过时。
            // AI 句柄要到 tick 6 左右才绑上。实测那一局：唤醒文件写着
            // aip=NOT-LOCAL，而 tick=6 的 state.txt 已经是 aip=ok。
            // 所以不能拿它当判据 —— 否则会拒绝一个其实能指挥的局面。
            '判据只有一个：**调 feiyu_status 看 canCommand**。\n' +
            '⚠️ 不要直接信上面那行 aip= —— 它是 tick=4 的快照，\n' +
            '   而 AI 句柄要到 tick 6 左右才绑上。实测过：唤醒文件写 NOT-LOCAL，\n' +
            '   两秒后的 state.txt 已经是 ok。\n' +
            '  canCommand=true  → 照常指挥\n' +
            '  canCommand=false → **先再读一次 state.txt 确认**；确实不行再说明原因\n' +
            '   （n/a = 大厅没设接管；NOT-LOCAL = 这个 AI 在别的机器上，\n' +
            '    而跨机指挥的通道已经证实不通——不要尝试广播）\n' +
            '⚠️ 以前这里写过「aiHostedLocally=false 也能靠广播指挥」——\n' +
            '   那是假的，GE_BroadcastMessage 从不对模组派发。已撤回。'
          const ctrl = new AbortController()
          for (const sid of wt.list) {
            try {
              // 第二个参数 signal 必填：DSH 内部第一行就是 signal.throwIfAborted()。
              await sc.prompt(
                {
                  requestId: `feiyu-wake-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
                  sessionId: sid,
                  mode: 'queue',
                  content: [{ type: 'text', text }],
                },
                ctrl.signal,
              )
            } catch {
              /* 单个会话投递失败不影响其它目标 */
            }
          }
        } catch {
          /* 文件还没生成等情况，静默跳过 */
        }
      }, pollSec * 1000)
      // unref：轮询定时器不应该拖住 node 的退出。
      stop?.unref?.()
    })
  }

  // ---------------------------------------------------------------- 自动归档战报
  // 一局结束时（state.txt 的 matchOver 从 unknown 变成胜负），自动把最终战况写成
  // 战报文件，免去玩家手动调 feiyu_curate。战报只是「原始素材」，提炼仍然交给 AI。
  //
  // 对局的判定：tick 回落到很小、或 matchOver 从未知变成已知 → 认为换了一局。
  if (pick(config, 'autoCurate') === true) {
    const statePath = path.join(gameDirOf(), 'state.txt')
    let lastOver = 'unknown'
    let curMatch = null // { id, startedAt }
    let pending = null // 已分胜负、等待战况稳定的待归档记录
    // 已经落过盘的那一份终局。state.txt 里的 matchOver=lose 会一直留着（直到下一局开始），
    // 没有这个记账，每 SETTLE_MS 就会把同一份终局重新归档成一个新目录。
    let lastArchived = null // { matchId, result, simtick, at }
    // 「读到半截 state.txt」的告警只报一次（每 5 秒刷一行没意义，但完全不报也不行）。
    let warnedIncomplete = false
    // 战报落盘失败的告警也按「每局一次」去重：失败会每 5 秒重试，不拦一下就是刷屏。
    let warnedWriteFail = null // 已经报过落盘失败的 matchId
    let stop2 = null
    let disposed2 = false
    ctx.on('dispose', () => {
      disposed2 = true
      if (stop2) clearInterval(stop2)
    })
    // 判定「战况已稳定」的阈值：simtick 连续这么久不再前进就认为真的结束了。
    const SETTLE_MS = 15000
    const MAX_WAIT_MS = 180000
    const writeReport = async (matchId, stateText, result) => {
      const dir = path.join(reportsDirOf(), matchId)
      const fs = await import('node:fs/promises')
      await fs.mkdir(dir, { recursive: true })
      const report = {
        matchId,
        result,
        finishedAt: new Date().toISOString(),
        gameDir: gameDirOf(),
        // 原文附上：AI 提炼时需要的正是这份最终快照。
        finalState: stateText,
      }
      await writeFile(path.join(dir, 'match.json'), JSON.stringify(report, null, 2), 'utf8')
      await writeFile(path.join(dir, 'final-state.txt'), stateText, 'utf8')
      return dir
    }
    const tick2 = async () => {
      try {
        const text = await readFile(statePath, 'utf8')
        const j = parseState(text)
        const over = j.matchOver || 'unknown'
        const tick = Number.isFinite(j.tick) ? j.tick : null
        const simtick = Number.isFinite(j.simtick) ? j.simtick : null

        // 半截 state.txt：这一拍**什么都不决策**（与 canCommand 同一个口径）。
        //
        // 半截文件的危害在这里有两种，都很难看：
        //   · matchOver= 还没写出来 → 读成 'unknown' → 被判成「换局」，把一份只差
        //     稳定 15 秒就归档的战报丢掉；
        //   · writeReport 会把**当前正文**当成终局快照存进 final-state.txt —— 那就是
        //     一份截断的战报，AI 提炼时会拿错数据（和上面「判负那一刻的中途快照」同一类错）。
        // 读不到完整快照就等下一拍（5 秒后），并**只提示一次**，免得每分钟刷一行。
        if (!j.complete) {
          if (!warnedIncomplete) {
            warnedIncomplete = true
            console.warn(
              `[feiyu] autoCurate 读到不完整的 state.txt（缺 ${j.completeMissing.join(' / ')} 行），` +
                `本拍跳过。偶发=模组正在重写（正常）；一直出现请查模组版本 —— ` +
                `完整的 state.txt 一定有 tick= / modver= / sync= 三行。`,
            )
          }
          return
        }
        warnedIncomplete = false

        // 新对局：tick 明显回退，或从「已结束」回到「进行中」
        //
        // 「回到进行中」这一条要求 `matchOver=` **这一行真的在**：模组在文件尾部才写它
        // （`sync=` 在它前面），所以半截文件完全可能「complete=true 但没有 matchOver=」。
        // 那种情况下 missing 会被读成 'unknown'，于是误判成换局、把 pending 丢掉 ——
        // 丢的是一份已经分胜负的战报。所以这里看的是「有没有这一行」，不是它的值。
        const overLinePresent = Object.prototype.hasOwnProperty.call(j.raw, 'matchOver')
        const restart =
          (tick !== null && tick <= 2) || (lastOver !== 'unknown' && overLinePresent && over === 'unknown')
        if (restart) {
          // 换局时丢弃待归档记录要说一声：那是**已经分胜负、只等战况稳定**的一份战报，
          // 静默丢掉等于「这局白打了」，而自动归档存在的理由就是免去手动 feiyu_curate。
          if (pending !== null) {
            console.warn(
              `[feiyu] 换局，丢弃还没落盘的战报 pending：matchId=${pending.matchId} ` +
                `result=${lastOver} simtick=${pending.lastSimtick} —— ` +
                `它只差「战况稳定 ${SETTLE_MS / 1000} 秒」就归档了，但下一局已经开始。`,
            )
          }
          curMatch = null
          pending = null
          lastArchived = null
        }
        if (curMatch === null && over === 'unknown') {
          curMatch = { id: `m${Date.now()}`, startedAt: new Date().toISOString() }
        }

        // 分出胜负后**不要立刻归档**。
        //
        // 实测踩过：matchOver 第一次变成 lose 时 simtick=2440，但那一局又跑了
        // 1600 个 tick 才真正停下（终局 simtick=4040，两边都升到时代3、军队 8/12）。
        // 立刻归档会让战报里是一份"判负那一刻的中途快照"，AI 提炼战法时会拿错数据。
        //
        // 改成：等 simtick 连续 SETTLE_MS 不再前进（或总等待超过 MAX_WAIT_MS）再落盘，
        // 这样归档的是真正的终局。
        //
        // ⚠️ 守卫原来写的是 `curMatch !== null && over !== 'unknown'`，于是「curMatch 还没
        // 建出来就到了终局」这一整类场景**一次都不落盘，而且没有任何提示**：
        //   · 插件是在对局最后一分钟才加载的（第一次 tick 就看到 matchOver=lose）；
        //   · 或者 state.txt 一开始就写着结果（游戏没有真的在跑，只是文件还在）。
        // 自动归档的理由正是「免去玩家手动调 feiyu_curate」，静默不落盘等于这个理由不存在。
        // 所以守卫只管 over，matchId 用 curMatch?.id 兜底（`m<时间戳>`）。
        // 代价是要自己贴一个 lastArchived：否则 state.txt 里那句 matchOver=lose 会一直留着，
        // 每 SETTLE_MS 就被重新判一次 settled，同一份终局会被反复落盘成好几个目录。
        if (over !== 'unknown' && lastArchived === null) {
          const now = Date.now()
          const matchId = curMatch?.id ?? `m${now}`
          if (pending === null) {
            pending = { matchId, firstAt: now, lastSimtick: simtick, lastChangeAt: now }
            if (curMatch === null) {
              console.log(
                `[feiyu] 第一次读到这份 state.txt 时对局已经结束（result=${over}，simtick=${simtick}）：` +
                  `按 m<时间戳> 归档，等战况稳定 ${SETTLE_MS / 1000} 秒后落盘。`,
              )
            }
          } else if (simtick !== null && simtick !== pending.lastSimtick) {
            pending.lastSimtick = simtick
            pending.lastChangeAt = now
          }
          const settled = now - pending.lastChangeAt >= SETTLE_MS
          const gaveUp = now - pending.firstAt >= MAX_WAIT_MS
          if (settled || gaveUp) {
            // ★ 2026-12-03: writeReport 的 mkdir/writeFile 原来和「读 state.txt」共用一个
            // catch，于是战报目录不可写时，落盘失败被当成「文件还没好」静默吞掉 ——
            // 一行日志都没有，「日志里没有『战报已自动归档』」会被读成「这局没结束」，
            // 而事实是归档每一拍都在失败。读写拆开后：写失败必须留痕（同局一次），
            // pending 不前进 ⇒ 下一拍继续重试，目录修好后仍会自动归档。
            try {
              const dir = await writeReport(pending.matchId, text, over)
              console.log(
                `[feiyu] 战报已自动归档：${dir}（结果 ${over}，simtick=${simtick}，` +
                  `${settled ? '战况已稳定' : '等待超时'}）`,
              )
              lastArchived = { matchId: pending.matchId, result: over, simtick, at: now }
              curMatch = null
              pending = null
              warnedWriteFail = null
            } catch (e) {
              if (warnedWriteFail !== pending.matchId) {
                warnedWriteFail = pending.matchId
                console.warn(
                  `[feiyu] autoCurate 战报落盘失败（matchId=${pending.matchId}，结果 ${over}）：` +
                    `${String(e?.message ?? e)} —— 这是归档失败，不是「这局还没结束」。` +
                    `查 ${reportsDirOf()} 是否可写、有没有空间。每 5 秒重试，成功前只报这一次。`,
                )
              }
            }
          }
        }
        lastOver = over
      } catch {
        /* 只剩「读 state.txt / 解析」这一层：文件不存在或正在被重写，下一轮再看。
           写战报的失败已经在上面单独 catch 掉了，不会掉进这里。 */
      }
    }
    // 5 秒一次足够：state.txt 本身每 5 秒才重写一次。
    stop2 = setInterval(() => {
      if (disposed2) return
      void tick2()
    }, 5000)
    stop2?.unref?.()
  }
}
