#!/usr/bin/env node
/**
 * tools/build.mjs —— 大肥鱼模组一键构建（剥非 ASCII → .sga → 可选安装）
 *
 * 原流程是三步手工 PowerShell，每一步都有「看起来成功」的失败模式：
 *
 *   1) 剥非 ASCII   <mod-repo>\aiassistant.scar → <工程>\assets\scar\<name>.scar
 *                  游戏编辑器不接受 ≥0x80 的字节；中文只能待在注释里
 *   2) 构建         以【游戏目录】为 cwd 跑 EssenceEditor.exe（eng_009：必须用
 *                  cmd /c 阻塞调用；PowerShell 的 & 会 0.03 秒返回、日志截断、
 *                  sga 不更新）
 *   3) 安装         archives\*.sga + *.aoe4mod → mods\extension\local\<key>\
 *
 * 四个已知的坑（脚本对每一个都留了证据，不靠「应该没问题」）：
 *
 *   · cwd 必须是游戏目录，否则 Renderer 阶段死 —— 脚本把 cwd 写进输出
 *   · 游戏必须关闭，否则 sga 拷贝失败；最坏的症状是 copy 返回成功、文件没更新
 *     —— 脚本在安装前重新探测 RelicCardinal.exe，并在拷贝后复核 MD5
 *   · sga 不在工程根目录，在 archives\ 下 —— 产物路径是算出来的，且核 mtime
 *   · mod.rdo 的 Version 与源码的 AI_MOD_VERSION 是两处手工值，没有任何联动
 *     —— 脚本把两个都读出来比对，不一致就警告
 *
 * 用法：
 *   node tools/build.mjs                     默认 profile=solo：只构建
 *   node tools/build.mjs --profile solo      单人版（源码 <mod-repo>\aiassistant.scar，工程 test1）
 *   node tools/build.mjs --profile mp        多人版（源码 mod\aiassistant.scar，工程 feiyu-mp）
 *   node tools/build.mjs --install           构建后装进 mods\extension\local\<key>\
 *   node tools/build.mjs --check             只检查前置条件（只读；有失败 → exit 1）
 *   node tools/build.mjs --check --install   连安装前置条件一起查
 *   node tools/build.mjs --timeout 900       构建超时秒数（默认 600，0 = 不超时）
 *
 * 环境变量（换机器/换 Steam 库时用，不用改代码）：
 *   FEIYU_GAME_DIR    游戏根目录（含 EssenceEditor.exe）
 *   FEIYU_MODS_DIR    本地模组目录（mods\extension\local）
 *   FEIYU_LOG_DIR     burn 日志目录（默认 <mod-repo>\logs）
 *   FEIYU_SOURCE      覆盖源码 .scar
 *   FEIYU_PROJECT     覆盖工程目录
 *
 * 退出码：0 成功 / 1 前置条件、构建、校验或安装失败 / 2 内部错误 / 64 用法错误
 *
 * ⚠ 默认只构建，不安装 —— 安装会覆盖正在用的模组。要装显式加 --install，
 *   并且先退出游戏。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// 机器相关常量：全部集中在这里，换机器只改这四行或设环境变量。
// 工程/源码路径不写死成某一个——profile 表就是唯一的映射来源。
// ---------------------------------------------------------------------------

if (process.platform !== 'win32') {
  console.error('本脚本只适用于 Windows：它要调 EssenceEditor.exe、tasklist、cmd /c。')
  process.exit(2)
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const DOCS = path.join(os.homedir(), 'Documents')
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const CMD = path.join(SYSTEM32, 'cmd.exe')
const TASKLIST = path.join(SYSTEM32, 'tasklist.exe')

const GAME_DIR = process.env.FEIYU_GAME_DIR || 'E:\\SteamLibrary\\steamapps\\common\\Age of Empires IV'
const MODS_LOCAL =
  process.env.FEIYU_MODS_DIR || path.join(DOCS, 'My Games', 'Age of Empires IV', 'mods', 'extension', 'local')
const LOG_DIR = process.env.FEIYU_LOG_DIR || 'C:\\aoe4ai\\logs'

// 每个 profile = 一条构建线。modFile / sgaName / installKey 必须与工程里的
// .aoe4mod 文件名、archives\ 里的产物名、local\ 下的目录名一致，否则会出现
// 「构建成功但装的是另一个 mod」。
const PROFILES = {
  solo: {
    label: '单人版',
    source: process.env.FEIYU_SOURCE || 'C:\\aoe4ai\\aiassistant.scar',
    project: process.env.FEIYU_PROJECT || path.join(DOCS, 'test1'),
    modFile: 'test1.aoe4mod',
    sgaName: 'test1',
    installKey: 'test1',
    logFile: 'build-solo.txt',
  },
  mp: {
    label: '多人版',
    source: process.env.FEIYU_SOURCE || path.join(REPO, 'mod', 'aiassistant.scar'),
    project: process.env.FEIYU_PROJECT || path.join(DOCS, 'feiyu-mp'),
    modFile: 'feiyu_mp.aoe4mod',
    sgaName: 'feiyu_mp',
    installKey: 'feiyu_mp',
    logFile: 'build-mp.txt',
  },
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const useColor = process.stdout.isTTY && !process.env.NO_COLOR
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s))
const red = c('31')
const green = c('32')
const yellow = c('33')
const dim = c('2')
const bold = c('1')

const pad = (n, w) => String(n).padStart(w, '0')
const fmtTime = (d) => {
  if (!d) return '-'
  const x = d instanceof Date ? d : new Date(d)
  return `${x.getFullYear()}-${pad(x.getMonth() + 1, 2)}-${pad(x.getDate(), 2)} ${pad(x.getHours(), 2)}:${pad(
    x.getMinutes(),
    2,
  )}:${pad(x.getSeconds(), 2)}`
}
const fmtSize = (n) => (n == null ? '-' : `${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} B`)
const fmtDur = (ms) => {
  if (ms == null) return '-'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`
}
const fmtExit = (code) => {
  if (code === null || code === undefined) return 'null'
  return `${code}（0x${(code >>> 0).toString(16).toUpperCase()}）`
}

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex').toUpperCase()
/** 项目文档里对 MD5 的简写是前 16 位（381ACEE095DC25F1），两台机器对号就看这个 */
const shortHash = (h) => (h ? h.slice(0, 16) : '-')
/** 读文件算 MD5；读不了给 null —— 检查/比较不该因为一个文件读失败就抛异常 */
function readHash(p) {
  try {
    return md5(fs.readFileSync(p))
  } catch {
    return null
  }
}

const statOrNull = (p) => {
  try {
    return fs.statSync(p)
  } catch {
    return null
  }
}
const isFile = (p) => {
  const s = statOrNull(p)
  return !!s && s.isFile()
}
const isDir = (p) => {
  const s = statOrNull(p)
  return !!s && s.isDirectory()
}

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { profile: 'solo', install: false, check: false, timeoutSec: 600, help: false }
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    let a = raw
    let val = null
    const eq = a.indexOf('=')
    if (a.startsWith('--') && eq > 0) {
      val = a.slice(eq + 1)
      a = a.slice(0, eq)
    }
    switch (a) {
      case '--profile': {
        const v = val !== null ? val : argv[++i]
        if (!v) throw new UsageError('--profile 后面要给 solo 或 mp')
        opts.profile = v
        break
      }
      case '--install':
        opts.install = true
        break
      case '--check':
        opts.check = true
        break
      case '--timeout': {
        const v = val !== null ? val : argv[++i]
        const n = Number(v)
        if (!Number.isFinite(n) || n < 0) throw new UsageError(`--timeout 要一个 ≥0 的秒数，收到：${v}`)
        opts.timeoutSec = n
        break
      }
      case '-h':
      case '--help':
        opts.help = true
        break
      default:
        throw new UsageError(`未知参数：${raw}（--help 看用法）`)
    }
  }
  return opts
}

function usage() {
  console.log(`大肥鱼 构建 —— ${Object.keys(PROFILES).join(' / ')} 两条构建线

  node tools/build.mjs                     profile=solo，只构建（默认不装）
  node tools/build.mjs --profile solo      单人版（源码 C:\\aoe4ai\\aiassistant.scar，工程 test1）
  node tools/build.mjs --profile mp        多人版（源码 mod\\aiassistant.scar，工程 feiyu-mp）
  node tools/build.mjs --install           构建后拷进 mods\\extension\\local\\<key>\\（先关游戏）
  node tools/build.mjs --check             只检查前置条件，不构建（有失败 → exit 1）
  node tools/build.mjs --timeout 900       构建超时秒数（默认 600，0 = 不超时）

流程：剥非 ASCII（并复核 = 0）→ cmd /c 调 EssenceEditor → 核 archives 里 sga 的
mtime/大小/MD5 →（--install）拷 sga + .aoe4mod 并复核 MD5。

退出码：0 成功   1 前置条件/构建/校验/安装失败   2 内部错误   64 用法错误

环境变量：FEIYU_GAME_DIR / FEIYU_MODS_DIR / FEIYU_LOG_DIR / FEIYU_SOURCE / FEIYU_PROJECT`)
}

// ---------------------------------------------------------------------------
// 路径解析：profile → 一条构建线需要的全部绝对路径
// ---------------------------------------------------------------------------

function resolveProfile(name) {
  const prof = PROFILES[name]
  if (!prof) throw new UsageError(`未知 profile：${name}（可选：${Object.keys(PROFILES).join(' / ')}）`)
  const project = path.resolve(prof.project)
  return {
    name,
    label: prof.label,
    source: path.resolve(prof.source),
    project,
    modFileName: prof.modFile,
    modFile: path.join(project, prof.modFile),
    sgaName: prof.sgaName,
    installKey: prof.installKey,
    logFile: path.join(LOG_DIR, prof.logFile),
    installDir: path.join(MODS_LOCAL, prof.installKey),
  }
}

// ---------------------------------------------------------------------------
// 输出：每一步都拿「证据」说话
// ---------------------------------------------------------------------------

function ok(ctx, label, detail = '') {
  ctx.pass++
  console.log(`  ${green('✓')} ${label}${detail ? '：' + detail : ''}`)
}
function warn(ctx, label, detail = '') {
  const msg = detail ? `${label}：${detail}` : label
  ctx.warns.push(msg)
  console.log(`  ${yellow('!')} ${label}${detail ? '：' + detail : ''}`)
}
function fail(ctx, label, detail = '') {
  const msg = detail ? `${label}：${detail}` : label
  ctx.fails.push(msg)
  console.log(`  ${red('✗')} ${label}${detail ? '：' + detail : ''}`)
}
function note(msg) {
  console.log(dim(`  ${msg}`))
}
function section(ctx, title) {
  ctx.step++
  console.log('')
  console.log(bold(`[${ctx.step}/${ctx.total}] ${title}`))
}

function hr() {
  console.log(dim('─'.repeat(72)))
}

function printHeader(ctx) {
  const cfg = ctx.cfg
  console.log(bold('大肥鱼 构建'))
  console.log(`  profile  ${cfg.name}（${cfg.label}）`)
  console.log(`  工程     ${cfg.project}`)
  console.log(`  源码     ${cfg.source}`)
  console.log(`  游戏     ${ctx.gameDir}`)
  console.log(`  产物     ${ctx.sgaPath}`)
  const mode = ctx.opts.check ? (ctx.opts.install ? '检查（只读，含安装前置）' : '检查（只读）') : ctx.opts.install ? '构建 + 安装' : '构建'
  console.log(`  模式     ${mode}`)
}

// ---------------------------------------------------------------------------
// 剥非 ASCII：逐字节删除 ≥0x80 的字节
//
// 注意：这是字节级删除，不是「把中文换成问号」。中文只能写在注释里 ——
// 写在字符串字面量里会被删成残句，编辑器那边可能直接语法错。
// ---------------------------------------------------------------------------

function stripNonAscii(buf) {
  const out = Buffer.allocUnsafe(buf.length)
  let n = 0
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]
    if (b < 0x80) out[n++] = b
  }
  return { buf: out.subarray(0, n), removed: buf.length - n }
}

function countNonAscii(buf) {
  let n = 0
  for (let i = 0; i < buf.length; i++) if (buf[i] >= 0x80) n++
  return n
}

function writeFileAtomic(dest, buf) {
  const dir = path.dirname(dest)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${dest}.tmp-${process.pid}`
  fs.writeFileSync(tmp, buf)
  try {
    fs.renameSync(tmp, dest)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw e
  }
}

// ---------------------------------------------------------------------------
// 读版本：AI_MOD_VERSION（源码常量）与 mod.rdo 的 Version（手工改的）
// ---------------------------------------------------------------------------

function readScarVersion(file) {
  if (!isFile(file)) return null
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const m = /^AI_MOD_VERSION\s*=\s*["']?([^"'\s]+)["']?/.exec(lines[i])
    if (m) return { value: m[1], line: i + 1 }
  }
  return null
}

function readModRdo(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  // 只认 Type="Mod" 的那个 DataObject：mod.rdo 里还嵌套着 ReflectLocString。
  const tag = /<DataObject\b[^>]*\bType\s*=\s*"Mod"[^>]*>/i.exec(text)
  if (!tag) return { name: null, version: null, found: false }
  const name = /\bName\s*=\s*"([^"]*)"/i.exec(tag[0])
  const ver = /\bVersion\s*=\s*"([^"]*)"/i.exec(tag[0])
  return { name: name ? name[1] : null, version: ver ? ver[1] : null, found: true }
}

function readManifest(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const get = (tag) => {
      const m = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(text)
      return m ? m[1].trim() : null
    }
    return { id: get('ID'), type: get('Type'), dataPath: get('DataGenericPath') }
  } catch {
    return { id: null, type: null, dataPath: null }
  }
}

// ---------------------------------------------------------------------------
// 进程探测：tasklist 是系统自带的，比拉一个 PowerShell 快一个数量级。
// 中文系统上「没找到」是一条本地化的 INFO 文本，不是 CSV —— 所以只认
// 以 "镜像名" 开头的那种行。
// ---------------------------------------------------------------------------

function probeProcess(image) {
  const r = spawnSync(TASKLIST, ['/FI', `IMAGENAME eq ${image}`, '/NH', '/FO', 'CSV'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (r.error) return { running: false, unknown: true, error: r.error.message }
  if (r.status !== 0) return { running: false, unknown: true, error: `tasklist exit ${r.status}` }
  const out = String(r.stdout || '')
  const re = new RegExp(`^"${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'i')
  const rows = out.split(/\r?\n/).filter((l) => re.test(l))
  const pids = rows.map((l) => (l.split('","')[1] || '').trim()).filter(Boolean)
  return { running: rows.length > 0, pids }
}

// ---------------------------------------------------------------------------
// 第 1 步：前置条件。一次把所有问题都列出来，不要修一个跑一次。
// ---------------------------------------------------------------------------

function stepPreconditions(ctx) {
  const cfg = ctx.cfg
  const opts = ctx.opts

  // 游戏目录
  if (!isDir(ctx.gameDir)) {
    fail(ctx, '游戏目录不存在', ctx.gameDir)
  } else {
    ok(ctx, '游戏目录', ctx.gameDir)
  }

  // EssenceEditor.exe
  if (!isFile(ctx.editor)) {
    fail(ctx, 'EssenceEditor.exe 不在游戏目录', ctx.editor)
  } else {
    const st = fs.statSync(ctx.editor)
    if (st.size < 1024 * 1024) warn(ctx, 'EssenceEditor.exe 尺寸可疑', `${fmtSize(st.size)} —— 是不是个占位文件？`)
    else ok(ctx, 'EssenceEditor.exe', `${fmtSize(st.size)}  ${fmtTime(st.mtime)}`)
  }

  // 工程目录
  if (!isDir(cfg.project)) {
    fail(ctx, '构建工程目录不存在', cfg.project)
  } else {
    ok(ctx, '构建工程目录', cfg.project)
  }

  // .aoe4mod（工程里可能有多个：test1 就同时有 test1.aoe4mod 和 feiyu_dev.aoe4mod）
  if (!isFile(cfg.modFile)) {
    const others = isDir(cfg.project)
      ? fs.readdirSync(cfg.project).filter((f) => /\.aoe4mod$/i.test(f))
      : []
    const hint = others.length ? `；工程里另有 ${others.join('、')}（profile 里钉死的是 ${cfg.modFileName}）` : ''
    fail(ctx, '.aoe4mod 清单不存在', cfg.modFile + hint)
  } else {
    const m = readManifest(cfg.modFile)
    ctx.manifest = m
    if (m.dataPath && m.dataPath !== 'assets') {
      // 理论上不会变，但清单说了算：万一 DataGenericPath 改了，路径要跟着改。
      ctx.assetsDir = path.resolve(cfg.project, m.dataPath)
      ctx.scarDest = path.join(ctx.assetsDir, 'scar', cfg.sgaName + '.scar')
    }
    ok(ctx, '构建清单', `${cfg.modFileName}  Type=${m.type || '?'}${m.id ? '  ID=' + m.id : ''}`)
    if (!m.id) warn(ctx, '清单里没有 <ID>', '烧出来的 sga 可能没有正确的模组身份')
  }

  // assets 目录（剥出来的 scar 写在这里）
  if (!isDir(ctx.assetsDir)) {
    fail(ctx, 'assets 目录不存在', ctx.assetsDir)
  } else {
    ok(ctx, 'assets 目录', ctx.assetsDir)
    const bp = path.join(ctx.assetsDir, '_default.burnproj')
    if (!isFile(bp)) {
      warn(ctx, '_default.burnproj 不存在', '烧包规则由它决定；缺了可能烧出一个空 sga')
    } else {
      ok(ctx, '_default.burnproj', fmtSize(fs.statSync(bp).size))
    }
  }

  // 源 .scar
  if (!isFile(cfg.source)) {
    fail(ctx, '源码 .scar 不存在', cfg.source)
  } else {
    const st = fs.statSync(cfg.source)
    if (st.size < 1024) warn(ctx, '源码 .scar 太小', `${fmtSize(st.size)} —— 确认路径指对了`)
    else if (countNonAscii(fs.readFileSync(cfg.source)) === 0) {
      ok(ctx, '源码 .scar', `${fmtSize(st.size)}  ${fmtTime(st.mtime)}（本来就没有非 ASCII）`)
    } else {
      ok(ctx, '源码 .scar', `${fmtSize(st.size)}  ${fmtTime(st.mtime)}`)
    }
  }

  // 写权限：只读目录会让第 4 步在 rename 时才炸，提前说。
  if (isDir(cfg.project)) {
    try {
      fs.accessSync(cfg.project, fs.constants.W_OK)
      ok(ctx, '工程目录可写', '')
    } catch {
      fail(ctx, '工程目录不可写', cfg.project)
    }
  }

  // 安装目标（只有 --install 时才关心）
  if (opts.install) {
    if (!isDir(MODS_LOCAL)) {
      fail(ctx, '本地模组目录不存在', `${MODS_LOCAL} —— 游戏装过吗？或设 FEIYU_MODS_DIR`)
    } else if (isDir(cfg.installDir)) {
      ok(ctx, '安装目标目录', cfg.installDir)
    } else {
      warn(ctx, '安装目标目录还不存在', `${cfg.installDir} —— --install 会创建`)
    }
  }
}

// ---------------------------------------------------------------------------
// 第 2 步：游戏/编辑器进程
//
// 游戏开着时 sga 拷贝会失败；而且失败方式很阴 —— 最坏的情况是「一切正常但
// 文件没更新」。所以在安装前会再查一次（不是这里查完就算数）。
// ---------------------------------------------------------------------------

function stepProcess(ctx) {
  const game = probeProcess('RelicCardinal.exe')
  if (game.unknown) {
    warn(ctx, '无法确认游戏是否在运行', `${game.error} —— sga 拷贝失败时先想到游戏`)
  } else if (!game.running) {
    ok(ctx, '游戏进程', '未运行（可以安全拷贝 sga）')
  } else {
    const pids = game.pids.join(',') || '?'
    const detail = `RelicCardinal.exe pid ${pids} —— 拷贝 sga 会失败，或「拷贝成功」但文件没更新`
    if (ctx.opts.install && ctx.opts.check) {
      // 检查安装前置时，游戏开着就是「现在装不了」——必须让 --check 失败，
      // 否则它会报「检查通过」而实际装不了。
      fail(ctx, '游戏正在运行', `${detail}；--install 现在做不了，先退出游戏`)
    } else if (ctx.opts.install) {
      warn(ctx, '游戏正在运行', `${detail} —— 这次构建会照做，但第 7 步安装会被拒`)
    } else {
      warn(ctx, '游戏正在运行', `${detail} —— 只构建可以；--install 会被拒`)
    }
  }

  const ed = probeProcess('EssenceEditor.exe')
  if (!ed.unknown && ed.running) {
    warn(ctx, '已有 EssenceEditor.exe 在跑', `pid ${ed.pids.join(',') || '?'} —— 并发构建会抢 cache\\，先确认上一次是不是卡住了`)
  }
}

// ---------------------------------------------------------------------------
// 第 3 步：版本核对
// ---------------------------------------------------------------------------

function stepVersions(ctx) {
  const cfg = ctx.cfg
  const v = readScarVersion(cfg.source)
  if (!v) warn(ctx, '源码里找不到 AI_MOD_VERSION', `${cfg.source} —— 拼写或变量名变了？`)
  else ok(ctx, '源码 AI_MOD_VERSION', `${v.value}  （${path.basename(cfg.source)}:${v.line}）`)

  const rdoPath = path.join(ctx.assetsDir, 'mod.rdo')
  const r = isFile(rdoPath) ? readModRdo(rdoPath) : null
  if (!r) warn(ctx, 'mod.rdo 读不出来', rdoPath)
  else if (!r.found) warn(ctx, 'mod.rdo 里没有 Type="Mod" 的 DataObject', rdoPath)
  else if (!r.version) warn(ctx, 'mod.rdo 里没有 Version 属性', `Name=${r.name || '?'}`)
  else ok(ctx, 'mod.rdo Version', `${r.version}  （Name=${r.name || '?'}）`)

  if (v && r && r.version) {
    if (v.value === r.version) {
      ok(ctx, '版本一致', `${v.value} = ${r.version}`)
    } else {
      warn(
        ctx,
        '版本不一致',
        `AI_MOD_VERSION=${v.value}，mod.rdo Version=${r.version} —— 两处都是手工的，没有任何联动`,
      )
      note('⇒ 改 mod.rdo 的 <DataObject Type="Mod" Version="..."> 或源码里的常量，让它们相等。')
      note('   两端 mod 版本撞车是致命的（载荷第 14 段就是它），发布前一定对齐。')
    }
  }
}

// ---------------------------------------------------------------------------
// 第 4 步：剥非 ASCII 并写入工程
//
// write=false 是 --check 的预演：只算差异，不落盘。
// ---------------------------------------------------------------------------

function stepProjectCopy(ctx, { write }) {
  const cfg = ctx.cfg
  if (!isFile(cfg.source)) {
    note('跳过：源码不存在')
    return
  }
  if (!isDir(ctx.assetsDir)) {
    note('跳过：assets 目录不存在')
    return
  }

  let srcBuf
  try {
    srcBuf = fs.readFileSync(cfg.source)
  } catch (e) {
    fail(ctx, '源码读不了', `${cfg.source}（${e.code || e.message}）`)
    return
  }

  const { buf, removed } = stripNonAscii(srcBuf)
  const bad = countNonAscii(buf)

  console.log(`  源      ${fmtSize(srcBuf.length)}`)
  console.log(`  剥离    ${removed} 个 ≥0x80 的字节（逐字节删除，不是替换）`)
  console.log(`  结果    ${fmtSize(buf.length)}  非 ASCII = ${bad}  ${bad === 0 ? green('✓') : red('✗')}`)

  if (bad !== 0) {
    // 按实现不可能发生；写出来是为了「复核确实做了」。
    fail(ctx, '剥非 ASCII 后复核失败', `仍有 ${bad} 个 ≥0x80 的字节`)
    return
  }

  const hash = md5(buf)
  const destExists = isFile(ctx.scarDest)
  const oldHash = destExists ? readHash(ctx.scarDest) : null
  if (destExists && oldHash === null) warn(ctx, '工程副本读不了', ctx.scarDest)

  if (destExists && oldHash !== null && oldHash !== hash) {
    const dm = fs.statSync(ctx.scarDest).mtimeMs
    const sm = fs.statSync(cfg.source).mtimeMs
    if (dm > sm + 2000) {
      warn(
        ctx,
        '工程副本比源码新且内容不同',
        '这次构建会用源码覆盖工程副本 —— 确认你没有只在工程副本里改过东西',
      )
    }
  }

  if (!write) {
    if (oldHash === hash) ok(ctx, '工程副本', `已是最新（MD5 ${shortHash(hash)}）`)
    else if (destExists) warn(ctx, '工程副本需要更新', `${shortHash(oldHash)} → ${shortHash(hash)}`)
    else warn(ctx, '工程副本还不存在', `${ctx.scarDest} —— 构建时会生成`)
    return
  }

  if (oldHash === hash) {
    ok(ctx, '工程副本', `内容相同，跳过写入（${shortHash(hash)}）`)
    ctx.scarWritten = false
    return
  }

  try {
    writeFileAtomic(ctx.scarDest, buf)
  } catch (e) {
    fail(ctx, '写入工程副本失败', `${ctx.scarDest}（${e.code || e.message}）`)
    return
  }

  // 落盘后再读一遍复核：写文件这件事本身也可能出错（杀毒、只读、磁盘满）。
  const back = fs.readFileSync(ctx.scarDest)
  const backBad = countNonAscii(back)
  if (back.length !== buf.length || backBad !== 0 || md5(back) !== hash) {
    fail(
      ctx,
      '工程副本落盘复核失败',
      `长度 ${back.length}（应为 ${buf.length}），非 ASCII=${backBad}，MD5 ${shortHash(md5(back))}`,
    )
    return
  }
  ctx.scarWritten = true
  ok(ctx, '工程副本', `${ctx.scarDest}  ${fmtSize(back.length)}  非 ASCII=0  MD5 ${shortHash(hash)}`)
}

// ---------------------------------------------------------------------------
// 第 5 步：构建
//
// 命令形状逐字照抄那条已经跑通过的：
//   cwd = 游戏目录（硬约束，否则 Renderer 阶段死）
//   cmd /c 阻塞调用（eng_009：PowerShell 的 & 会 0.03 秒返回、日志截断）
// ---------------------------------------------------------------------------

function editorCommand(cfg) {
  const q = (s) => `"${s}"`
  return [
    '.\\EssenceEditor.exe',
    '--build_mod',
    q(cfg.modFile),
    '--no_burn_window',
    '--auto_close_burn_window',
    '--burn_configuration',
    'Release',
    '--burn_platform',
    'PC',
    '--burn_quality',
    'Production',
    '--burn_log_path',
    q(cfg.logFile),
    '--quiet_crash_report',
  ].join(' ')
}

function runEditor(ctx) {
  return new Promise((resolve) => {
    const cmdLine = editorCommand(ctx.cfg)
    const t0 = Date.now()
    let settled = false
    let printed = 0
    const tail = []
    let pending = ''
    const utf8 = new StringDecoder('utf8')
    // 中文 Windows 的子进程 stdout 是 OEM 代码页（936），不是 UTF-8。
    // 日志文件是 ASCII，这里是尽力而为：出错提示至少要是人看得懂的。
    let gbk = null
    try {
      gbk = new TextDecoder('gbk')
    } catch {
      /* 没有 ICU 就只按 UTF-8 */
    }

    const done = (r) => {
      if (settled) return
      settled = true
      resolve({ ...r, startedAt: t0, elapsedMs: Date.now() - t0 })
    }

    let child
    try {
      child = spawn(CMD, ['/d', '/s', '/c', cmdLine], {
        cwd: ctx.gameDir,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      done({ launched: false, error: e, exitCode: null, timedOut: false })
      return
    }

    const onChunk = (buf) => {
      let text = utf8.write(buf)
      if (text.includes('\uFFFD') && gbk) text = gbk.decode(buf)
      pending += text
      let idx
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx).replace(/\r$/, '')
        pending = pending.slice(idx + 1)
        if (!line.trim()) continue
        tail.push(line)
        if (tail.length > 80) tail.shift()
        if (printed < 200) {
          console.log(dim(`  │ ${line.slice(0, 400)}`))
          printed++
        }
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)

    const timer =
      ctx.opts.timeoutSec > 0
        ? setTimeout(() => {
            try {
              spawnSync(path.join(SYSTEM32, 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], {
                windowsHide: true,
              })
            } catch {
              /* ignore */
            }
            done({ launched: true, exitCode: null, signal: null, timedOut: true, tail })
          }, ctx.opts.timeoutSec * 1000)
        : null

    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      done({ launched: false, error: e, exitCode: null, timedOut: false, tail })
    })

    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer)
      if (pending.trim()) {
        tail.push(pending.trim())
        if (printed < 200) console.log(dim(`  │ ${pending.trim().slice(0, 400)}`))
      }
      done({ launched: true, exitCode: code, signal, timedOut: false, tail })
    })
  })
}

function readLogTail(file, n) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
    return lines.slice(-n)
  } catch {
    return null
  }
}

function printLogTail(lines) {
  if (!lines || !lines.length) return
  console.log(dim('  日志尾部：'))
  for (const l of lines) console.log(dim(`  │ ${l.slice(0, 300)}`))
}

async function stepBuild(ctx) {
  const cfg = ctx.cfg
  const logDir = path.dirname(cfg.logFile)
  try {
    fs.mkdirSync(logDir, { recursive: true })
  } catch (e) {
    fail(ctx, '构建日志目录无法创建', `${logDir}（${e.code || e.message}）`)
    return false
  }

  const logBefore = statOrNull(cfg.logFile)

  console.log(`  cwd     ${ctx.gameDir}`)
  note('← 硬约束：不是游戏目录会在 Renderer 阶段死')
  console.log(`  cmd     ${editorCommand(cfg)}`)
  console.log(`  log     ${cfg.logFile}`)

  ctx.buildT0 = Date.now()
  const r = await runEditor(ctx)

  if (!r.launched) {
    fail(ctx, '无法启动 cmd.exe', String((r.error && r.error.message) || r.error))
    return false
  }

  const tail = readLogTail(cfg.logFile, 16)
  const logAfter = statOrNull(cfg.logFile)
  // 只有「本次真的写过」的日志才拿来看。上一次留下的日志尾巴会把人带向错误结论
  // ——这正是这个项目最贵的一课：日志里没有 ≠ 没发生，日志里有也可能是旧的。
  const logFresh = !!logAfter && (!logBefore || logAfter.mtimeMs !== logBefore.mtimeMs)

  if (r.timedOut) {
    fail(ctx, '构建超时', `超过 ${ctx.opts.timeoutSec} 秒，已 taskkill /t /f`)
  } else if (r.exitCode === 0) {
    ok(ctx, 'EssenceEditor 退出码', `0  （${fmtDur(r.elapsedMs)}）`)
  } else {
    fail(ctx, 'EssenceEditor 退出码', `${fmtExit(r.exitCode)}  ${r.signal ? 'signal=' + r.signal : ''}（${fmtDur(r.elapsedMs)}）`)
  }

  if (!logAfter) {
    warn(ctx, '构建日志没有生成', cfg.logFile)
  } else if (!logFresh) {
    warn(ctx, '构建日志没有更新', `mtime 还是 ${fmtTime(logAfter.mtime)} —— 编辑器可能根本没跑到烧包`)
  } else {
    ok(ctx, '构建日志', `${fmtSize(logAfter.size)}  ${fmtTime(logAfter.mtime)}`)
  }

  if (logFresh) {
    printLogTail(tail)
    const errs = (tail || []).filter((l) => /\(E\)|\(F\)|ERROR|FAILED/i.test(l))
    if (errs.length) warn(ctx, '构建日志里有错误行', errs.slice(0, 3).join(' ／ '))
  } else if (tail) {
    note('不打印日志尾：这份是上一次构建留下的（本次没有更新），看了会误判')
  }

  return r.exitCode === 0 && !r.timedOut
}

// ---------------------------------------------------------------------------
// 第 6 步：验证产物
//
// 判据是三个独立证据，缺一不可：文件存在、mtime 是刚才、大小不是空壳。
// 这一步专门用来抓「exit=0 但 sga 没更新」——那才是这行最贵的坑。
// ---------------------------------------------------------------------------

function listArchives(ctx) {
  const dir = path.join(ctx.cfg.project, 'archives')
  if (!isDir(dir)) {
    note(`目录不存在：${dir}`)
    return
  }
  const files = fs.readdirSync(dir).filter((f) => /\.sga$/i.test(f))
  if (!files.length) {
    note('archives\\ 里没有任何 .sga')
    return
  }
  for (const f of files) {
    const s = fs.statSync(path.join(dir, f))
    console.log(dim(`    ${f.padEnd(26)} ${fmtSize(s.size).padStart(12)}  ${fmtTime(s.mtime)}`))
  }
}

function stepVerify(ctx) {
  const cfg = ctx.cfg
  const st = statOrNull(ctx.sgaPath)

  if (!st || !st.isFile()) {
    fail(ctx, '产物不存在', `${ctx.sgaPath} —— 构建返回了，但 archives\\ 里没有这个文件（sga 不在工程根目录）`)
    note('archives\\ 现有文件：')
    listArchives(ctx)
    return false
  }

  const fresh = st.mtimeMs >= ctx.buildT0 - 2000
  if (!fresh) {
    fail(
      ctx,
      '产物没有更新',
      `mtime ${fmtTime(st.mtime)} 早于本次构建开始 ${fmtTime(new Date(ctx.buildT0))} —— 这就是「exit=0 但文件没更新」`,
    )
  } else {
    ok(ctx, '产物新鲜度', `mtime ${fmtTime(st.mtime)} ≥ 构建开始 ${fmtTime(new Date(ctx.buildT0))}`)
  }

  let buf
  try {
    buf = fs.readFileSync(ctx.sgaPath)
  } catch (e) {
    fail(ctx, '产物读不了', `${ctx.sgaPath}（${e.code || e.message}）`)
    return false
  }

  const hash = md5(buf)
  console.log(`  文件    ${ctx.sgaPath}`)
  console.log(`  大小    ${fmtSize(buf.length)}`)
  console.log(`  mtime   ${fmtTime(st.mtime)}`)
  console.log(`  MD5     ${bold(hash)}`)
  console.log(`  短号    ${hash.slice(0, 16)}   ← 两台机器对号看这个`)

  if (buf.length === 0) fail(ctx, '产物是 0 字节', '空 sga —— 烧包根本没写内容')
  else if (buf.length < 100 * 1024) warn(ctx, '产物偏小', `${fmtSize(buf.length)} —— 正常应有 1.5 MB 量级，确认烧包规则匹配到文件了`)
  else ok(ctx, '产物大小', fmtSize(buf.length))

  ctx.sgaHash = hash

  // 有没有「别的 sga 也被更新了」——工程或 .aoe4mod 指错时会这样。
  // 症状是产物名对不上，但人不一定看得出来，所以点名。
  const archDir = path.join(cfg.project, 'archives')
  if (isDir(archDir)) {
    const expected = `${cfg.sgaName}.sga`.toLowerCase()
    const freshOthers = fs
      .readdirSync(archDir)
      .filter((f) => /\.sga$/i.test(f) && f.toLowerCase() !== expected)
      .filter((f) => {
        const s = statOrNull(path.join(archDir, f))
        return s && s.mtimeMs >= ctx.buildT0 - 2000
      })
    if (freshOthers.length) {
      warn(ctx, '这次还更新了别的 sga', `${freshOthers.join('、')} —— 确认工程和 .aoe4mod 指对了`)
    }
  }

  // 已经在 local\ 里那份（只读比较，不改）
  const installedPath = path.join(cfg.installDir, cfg.sgaName + '.sga')
  if (isFile(installedPath)) {
    const ih = readHash(installedPath)
    if (ih === null) {
      warn(ctx, '本地已装的那份读不了', installedPath)
    } else if (ih === hash) {
      console.log(dim(`  本地已装：与本次产物一致（${shortHash(ih)}）`))
    } else {
      warn(
        ctx,
        '本地已装的是另一份',
        `${shortHash(ih)} ≠ 新产物 ${shortHash(hash)} —— 游戏里跑的还是旧的${ctx.opts.install ? '' : '；加 --install 才会更新'}`,
      )
    }
  } else {
    console.log(dim('  本地未装：--install 才会拷到 local\\'))
  }

  // 顺带把 archives 里的其它 sga 列出来：有意外产物一眼看见。
  note('archives\\ 现有 sga：')
  listArchives(ctx)

  return ctx.fails.length === 0
}

// ---------------------------------------------------------------------------
// 第 7 步：安装（可选）
//
// 两个动作：新文件先写 .new-<pid> 再 rename（中途死不破坏旧文件），
// 拷完重读 MD5 与源比对。被占用时给明确的 EBUSY/EPERM，而不是「成功了」。
// ---------------------------------------------------------------------------

function installOne(ctx, src, dest, label) {
  let srcBuf
  try {
    srcBuf = fs.readFileSync(src)
  } catch (e) {
    fail(ctx, `${label} 读不了`, `${src}（${e.code || e.message}）`)
    return false
  }
  const srcHash = md5(srcBuf)
  const prev = isFile(dest) ? readHash(dest) : null

  if (prev === srcHash) {
    ok(ctx, label, `已是最新，跳过拷贝（${shortHash(srcHash)}）`)
    return true
  }

  // 锁检查：游戏/编辑器开着时，r+ 会直接 EBUSY/EPERM。这里只开不开写。
  if (prev) {
    try {
      const fd = fs.openSync(dest, 'r+')
      fs.closeSync(fd)
    } catch (e) {
      if (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') {
        fail(ctx, `${label} 被占用`, `${dest}（${e.code}）—— 游戏或编辑器还开着？关掉再装`)
        return false
      }
    }
  }

  const tmp = `${dest}.new-${process.pid}`
  try {
    fs.copyFileSync(src, tmp)
    const tmpHash = md5(fs.readFileSync(tmp))
    if (tmpHash !== srcHash) throw new Error(`临时副本 MD5 不符（${shortHash(tmpHash)} ≠ ${shortHash(srcHash)}）`)
    fs.renameSync(tmp, dest)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    fail(ctx, `${label} 拷贝失败`, `${dest}（${e.code || ''} ${e.message}）`)
    return false
  }

  const finalHash = md5(fs.readFileSync(dest))
  if (finalHash !== srcHash) {
    fail(ctx, `${label} 拷贝后校验失败`, `${shortHash(finalHash)} ≠ 源 ${shortHash(srcHash)}`)
    return false
  }
  ok(ctx, label, `${dest}  ${fmtSize(srcBuf.length)}  MD5 ${shortHash(srcHash)}${prev ? `（旧 ${shortHash(prev)}）` : ''}`)
  return true
}

/** 同一个 mod 的两份副本谁赢是引擎按优先级定的 —— 发布流程要求发布后把 local 那份挪走。 */
function warnSubscriptionCopies(ctx) {
  const cfg = ctx.cfg
  const subsRoot = path.join(path.dirname(cfg.installDir), 'subscriptions')
  if (!isDir(subsRoot)) return
  const hits = []
  for (const ent of fs.readdirSync(subsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const f = path.join(subsRoot, ent.name, cfg.sgaName + '.sga')
    const h = isFile(f) ? readHash(f) : null
    if (h) hits.push({ key: ent.name, hash: h })
  }
  if (!hits.length) return
  const cur = ctx.sgaHash || (isFile(ctx.sgaPath) ? readHash(ctx.sgaPath) : null)
  const diff = hits.filter((h) => h.hash !== cur)
  const same = hits.filter((h) => h.hash === cur)
  if (diff.length) {
    warn(
      ctx,
      'subscriptions 里还有同一 mod 的旧副本',
      `${diff.map((h) => h.key).join('、')} 的 MD5 不同 —— 同一 mod 的两份副本按优先级挂载，旧的那份可能赢`,
    )
  }
  if (same.length) {
    warn(
      ctx,
      'subscriptions 里有一份相同的副本',
      '内容一致，但发布流程要求发布后把 local 那份挪走；否则以后改了 local 还是旧版本在跑',
    )
  }
}

function stepInstall(ctx) {
  const cfg = ctx.cfg

  // 构建期间用户可能把游戏打开了 —— 查一次，不信任第 2 步的结论。
  const game = probeProcess('RelicCardinal.exe')
  if (game.unknown) {
    warn(ctx, '无法确认游戏是否在运行', `${game.error} —— 继续安装，但拷完会复核 MD5`)
  } else if (game.running) {
    fail(ctx, '游戏在运行，拒绝安装', `RelicCardinal.exe pid ${game.pids.join(',') || '?'} —— 关掉游戏再跑`)
    return false
  }

  try {
    fs.mkdirSync(cfg.installDir, { recursive: true })
  } catch (e) {
    fail(ctx, '安装目录无法创建', `${cfg.installDir}（${e.code || e.message}）`)
    return false
  }

  const sgaDest = path.join(cfg.installDir, cfg.sgaName + '.sga')
  const modDest = path.join(cfg.installDir, cfg.modFileName)
  const a = installOne(ctx, ctx.sgaPath, sgaDest, 'sga')
  const b = installOne(ctx, cfg.modFile, modDest, '清单')

  if (a && b) {
    warnSubscriptionCopies(ctx)
    return ctx.fails.length === 0
  }
  return false
}

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

function printNextSteps(ctx, mode) {
  const name = ctx.cfg.name
  console.log('')
  if (mode === 'check') {
    if (ctx.opts.install) {
      console.log(dim(`  可以构建 + 安装：node tools/build.mjs --profile ${name} --install`))
    } else {
      console.log(dim(`  可以构建：node tools/build.mjs --profile ${name}`))
      console.log(dim(`  要装进游戏：node tools/build.mjs --profile ${name} --install   （先退出游戏）`))
    }
  } else if (!ctx.opts.install) {
    console.log(dim(`  产物在工程里，还没装进游戏：node tools/build.mjs --profile ${name} --install   （先退出游戏）`))
  } else {
    console.log(dim('  已装到 local\\。启动游戏前确认另一台机器的 sga MD5 与这份完全一致。'))
  }
  console.log(dim('  改版本号时：源码的 AI_MOD_VERSION 与 mod.rdo 的 Version 必须一起改。'))
}

function finish(ctx, mode) {
  console.log('')
  hr()
  const failed = ctx.fails.length > 0
  const head = failed ? red('失败') : green(mode === 'check' ? '检查通过' : '构建成功')
  console.log(`${bold('结果')}  ${head}    通过 ${ctx.pass}  警告 ${ctx.warns.length}  失败 ${ctx.fails.length}`)
  for (const w of ctx.warns) console.log(`  ${yellow('!')} ${w}`)
  for (const f of ctx.fails) console.log(`  ${red('✗')} ${f}`)
  if (!failed) printNextSteps(ctx, mode)
  return failed ? 1 : 0
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function makeCtx(opts) {
  const cfg = resolveProfile(opts.profile)
  const ctx = {
    opts,
    cfg,
    gameDir: GAME_DIR,
    editor: path.join(GAME_DIR, 'EssenceEditor.exe'),
    assetsDir: path.join(cfg.project, 'assets'),
    scarDest: path.join(cfg.project, 'assets', 'scar', cfg.sgaName + '.scar'),
    sgaPath: path.join(cfg.project, 'archives', cfg.sgaName + '.sga'),
    manifest: null,
    step: 0,
    total: 0,
    pass: 0,
    warns: [],
    fails: [],
    buildT0: null,
    sgaHash: null,
    scarWritten: false,
  }
  return ctx
}

function gate(ctx) {
  if (!ctx.fails.length) return true
  console.log('')
  console.log(red('  有问题没通过，后面的步骤跳过（先修上面 ✗ 的项）'))
  return false
}

async function runCheck(ctx) {
  ctx.total = 4
  printHeader(ctx)
  section(ctx, '前置条件')
  stepPreconditions(ctx)
  section(ctx, '进程占用')
  stepProcess(ctx)
  section(ctx, '版本核对')
  stepVersions(ctx)
  section(ctx, '工程副本（剥字节预演，不落盘）')
  stepProjectCopy(ctx, { write: false })
  return finish(ctx, 'check')
}

async function runBuildFlow(ctx) {
  ctx.total = ctx.opts.install ? 7 : 6
  printHeader(ctx)

  section(ctx, '前置条件')
  stepPreconditions(ctx)
  section(ctx, '进程占用')
  stepProcess(ctx)
  section(ctx, '版本核对')
  stepVersions(ctx)
  if (!gate(ctx)) return finish(ctx, 'build')

  section(ctx, '剥非 ASCII')
  stepProjectCopy(ctx, { write: true })
  if (!gate(ctx)) return finish(ctx, 'build')

  section(ctx, '构建')
  const built = await stepBuild(ctx)
  if (!built) return finish(ctx, 'build')

  section(ctx, '验证产物')
  stepVerify(ctx)
  if (!gate(ctx)) return finish(ctx, 'build')

  if (ctx.opts.install) {
    section(ctx, '安装')
    stepInstall(ctx)
  }

  return finish(ctx, 'build')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    usage()
    return 0
  }
  const ctx = makeCtx(opts)
  return opts.check ? runCheck(ctx) : runBuildFlow(ctx)
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((e) => {
    if (e instanceof UsageError) {
      console.error(`用法错误：${e.message}`)
      console.error('用 --help 看用法。')
      process.exitCode = 64
      return
    }
    console.error(red(`内部错误：${(e && e.stack) || e}`))
    process.exitCode = 2
  })
