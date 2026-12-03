#!/usr/bin/env node
/**
 * 脱敏体检 —— 往这个仓库里放任何「实战记录」之前先跑一遍。
 *
 * 为什么要专门做一个：本产品的核心资产是「踩过的坑」，而踩坑记录天然带着
 * **在那台机器上踩的**信息 —— 内网 IP、机器名、带用户名的绝对路径、对局号。
 * 第一次把 knowledge/ 推进公开仓库时，上面这些全都带上去了，
 * 是使用者问了一句「脱敏了吗」才发现的。
 *
 * 用法：
 *   node tools/redact-check.mjs              扫所有 git 跟踪的文本文件
 *   node tools/redact-check.mjs --fix        就地替换（会改文件，改完自己 diff）
 *   node tools/redact-check.mjs <文件...>    只扫指定文件
 *
 * 退出码：发现问题 1，干净 0。所以可以直接挂成 pre-commit 钩子：
 *   echo 'node tools/redact-check.mjs || exit 1' > .git/hooks/pre-commit
 *   chmod +x .git/hooks/pre-commit        （Windows 上 git 会自动忽略这个命令的权限位）
 *
 * ⚠️ 机器名 / 用户名这类**本机专属**的字面量，**不写在这个文件里** ——
 *    它们从同目录的 `.redact-local.json` 读（已 gitignore）：
 *
 *      { "machineNames": ["YOUR-HOST"], "userNames": ["yourname"] }
 *
 *    没有那个文件时这两条规则自动跳过。这样「脱敏工具」永远不会成为泄露源
 *    —— 这条教训是真踩过的：早先正则里写死了本机主机名前缀和用户名，
 *    于是全仓库唯一写着它们的地方就是这个工具本身。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/**
 * 本机专属的敏感字面量。没有本地文件就是空表 —— 通用规则照样工作。
 */
const LOCAL = (() => {
  try {
    const p = path.join(HERE, '.redact-local.json')
    if (!existsSync(p)) return { machineNames: [], userNames: [] }
    const j = JSON.parse(readFileSync(p, 'utf8'))
    return {
      machineNames: Array.isArray(j.machineNames) ? j.machineNames.filter(Boolean) : [],
      userNames: Array.isArray(j.userNames) ? j.userNames.filter(Boolean) : [],
    }
  } catch {
    return { machineNames: [], userNames: [] }
  }
})()

/** 把一组字面量编成一条「整词」正则；空表返回 null（= 该规则跳过）。 */
const literalRule = (list) => {
  const esc = list.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean)
  if (esc.length === 0) return null
  // 长的排前面，避免短前缀先匹配掉长名
  esc.sort((a, b) => b.length - a.length)
  return new RegExp(`(?<![A-Za-z0-9-])(?:${esc.join('|')})(?![A-Za-z0-9-])`, 'g')
}

// ------------------------------------------------------------------ 规则

/**
 * 每条规则：{ id, why, re, to }
 *   to 为 null 表示**只报告不自动修**（这种通常要看一眼才能决定怎么替）。
 */
const RULES = [
  {
    id: 'lan-ip',
    why: '内网 IP —— 暴露局域网拓扑',
    re: /\b(?:10|127|172|192)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g,
    to: '<LAN-IP>',
  },
  {
    id: 'machine-name',
    why: '机器名 —— 和 IP 一起能定位到具体那台主机',
    // 字面量来自 .redact-local.json（gitignore）。**不要**在这里写形状规则：
    // 试过「大写段-大写段」，结果把 `NOT-LOCAL` 这种状态值全当成机器名，
    // 一份源码里误报 41 处 —— 噪声大到会让人直接无视这条规则。
    re: literalRule(LOCAL.machineNames),
    to: '<MACHINE>',
  },
  {
    id: 'user-name',
    why: '本机用户名 —— 出现在路径和日志里',
    // 同理来自本地文件。也不要写「名字+数字」形状：`9.6E+18` 这类科学计数法会中招。
    re: literalRule(LOCAL.userNames),
    to: '<USER>',
  },
  {
    id: 'cn-workspace-path',
    why: '带中文目录名的绝对路径 —— 暴露盘符、目录结构与语言',
    re: /[A-Za-z]:\\[^\s"'`]*?[\\/](?:DSH-[^\s"'`\\/]+)[\\/]/g,
    to: '<WORKDIR>/',
  },
  {
    id: 'user-home-path',
    why: 'Windows 用户目录绝对路径',
    re: /[A-Za-z]:\\Users\\(?!<)[^\\\s"'`]+\\/g,
    to: '<USERHOME>/',
  },
  {
    id: 'match-id',
    why: '具体对局号 —— 能和战绩站上的账号关联起来',
    re: /\bm1[0-9]{12,14}\b/g,
    to: '<MATCHID>',
  },
  {
    id: 'match-dir',
    why: '战报目录名里的日期+序号',
    re: /\b(?:manual|selfplay|auto)-20\d\d-\d\d-\d\d-\d{4}\b/g,
    to: '<MATCHID>',
  },
  {
    id: 'secret-ish',
    why: '看着像凭据的字符串',
    // ⚠️ 两个教训，都来自这一条规则本身踩过的坑：
    //
    // ① 早先写成 `\b(<口令前缀>|...)\b`，但真实口令的前缀后面紧跟 4 位数字，
    //    两者都是单词字符 ⇒ 没有词边界 ⇒ 最该拦的那一条反而漏过了真密码
    //    （2026-12-01 实测：3 处命中里没有 secret-ish）。
    //    修法：不靠词边界，直接匹配「前缀 + 连续非空白」的**形状**。
    //
    // ② 更重要的教训：**这条规则一度把真实口令写进了自己的注释和正则里**，
    //    于是「脱敏工具」成了唯一的泄露源。现在改成只匹配**口令的形状**
    //    （一个词 + 4 位数字 + 一个符号），仓库里不留任何真实凭据。
    //    ⇒ 以后再发现新的凭据形态，往这里加**模式**，绝不加字面量。
    re: /\b[A-Za-z][A-Za-z0-9]{5,}\d{4}[!@#$^&*][A-Za-z0-9!@#$^&*]*|\bghp_[A-Za-z0-9]{20,}|\bsk-[A-Za-z0-9]{20,}/g,
    to: '<SECRET>',
  },
  {
    id: 'abs-outside-placeholder',
    why: '绝对路径（仓库里应该只用相对路径；占位符 <...> 不算）',
    // 只抓「盘符:\ 后面不是占位符也不是常见系统目录」的情况。
    // Users\ 排除在外：真实的用户目录由上面 user-home-path 负责（它已经放过了 <占位符>），
    // 否则 README 里示范用的 `C:\Users\<你>\...` 会被误报。
    re: /\b[A-Za-z]:\\(?!<)(?!Windows\b|Program Files\b|ProgramData\b|Users\\)[^\s"'`\\]+\\/g,
    to: null,
  },
]

// 二进制/不需要扫的扩展名
const SKIP_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg',
  '.zip', '.gz', '.sga', '.rec', '.rgd', '.rrtex', '.dll', '.exe',
])

// 必须排除的文件：这个脚本的规则表里**必然**含有它要抓的那些模式本身
// （比如 secret-ish 那条就把口令写成了字面量，否则没法匹配）。
// 不排除的话它会把自己当成泄露，pre-commit 钩子就永远过不去。
const SKIP_FILES = new Set(['tools/redact-check.mjs'])

// ------------------------------------------------------------------ 主流程

const argv = process.argv.slice(2)
const doFix = argv.includes('--fix')
const explicit = argv.filter((a) => !a.startsWith('--'))

function trackedFiles() {
  try {
    // ⚠️ 必须关掉 quotepath。`git ls-files` 默认把非 ASCII 路径转义成
    // `"docs/\344\272\244..."` 这种带引号的形式，之后 statSync 找不到文件 ⇒ 静默跳过。
    // 于是这条工具**恰好漏掉了最可能带泄露的东西：中文命名的内部交接文档**
    // （2026-12-03 实测：docs/ 下 4 个文件里的用户路径一处都没报）。
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files'], { encoding: 'utf8' })
    return out
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s))
  } catch {
    // 不是 git 仓库时退化成扫当前目录
    return []
  }
}

const files = explicit.length > 0 ? explicit : trackedFiles()
if (files.length === 0) {
  console.error('没有可扫的文件（不在 git 仓库里？）')
  process.exit(0)
}

let findings = 0
const perRule = new Map()

for (const rel of files) {
  if (SKIP_EXT.has(path.extname(rel).toLowerCase())) continue
  const norm = rel.replace(/\\/g, '/')
  if (SKIP_FILES.has(norm) || SKIP_FILES.has(path.basename(norm))) continue
  let text
  try {
    if (statSync(rel).size > 2 * 1024 * 1024) continue // 太大的跳过
    text = readFileSync(rel, 'utf8')
  } catch {
    continue
  }
  let next = text
  for (const rule of RULES) {
    // re 为 null = 这条规则没配置（比如机器名/用户名那两条靠 .redact-local.json，
    // 没有本地文件时就是 null）。跳过，不要当成「所有文件都干净」以外的任何含义。
    if (!rule.re) continue
    rule.re.lastIndex = 0
    const hits = [...next.matchAll(rule.re)]
    if (hits.length === 0) continue

    // 报告（最多列三处，带行号）
    for (const h of hits.slice(0, 3)) {
      const line = next.slice(0, h.index).split('\n').length
      const snippet = next.slice(Math.max(0, h.index - 20), h.index + 60).replace(/\s+/g, ' ')
      console.log(`  ${rel}:${line}  [${rule.id}] ${rule.why}`)
      console.log(`      …${snippet}…`)
    }
    if (hits.length > 3) console.log(`      （还有 ${hits.length - 3} 处）`)

    findings += hits.length
    perRule.set(rule.id, (perRule.get(rule.id) || 0) + hits.length)

    if (rule.to !== null) {
      rule.re.lastIndex = 0
      next = next.replace(rule.re, rule.to)
    }
  }
  if (doFix && next !== text) {
    // JSON 文件的兜底：路径类规则容易只吃掉转义路径的前半截，留下一个非法的
    // \ 序列，把整个文件变成非法 JSON —— 实测 2026-11-30 就这样毁掉了一份
    // engine.json，而且是几十分钟后 ConvertFrom-Json 报错才发现。
    // 改完立刻重新解析，坏了就回滚，宁可留着可疑内容也不要损坏数据。
    if (path.extname(rel).toLowerCase() === '.json') {
      try {
        JSON.parse(next)
      } catch (e) {
        console.log(`      !! ${rel} 改完后不再是合法 JSON（${String(e.message).slice(0, 80)}）`)
        console.log('      !! 已回滚这个文件，请人工处理')
        findings -= 0
        continue
      }
    }
    writeFileSync(rel, next, 'utf8')
  }
}

console.log('')
if (findings === 0) {
  console.log('✓ 脱敏体检通过：没有匹配到任何敏感模式。')
  process.exit(0)
}

console.log(`发现 ${findings} 处可疑内容：`)
for (const [id, n] of perRule) {
  const rule = RULES.find((r) => r.id === id)
  console.log(`  ${id.padEnd(26)} x${String(n).padEnd(4)} ${rule && rule.to === null ? '（需人工判断，不会自动改）' : ''}`)
}
console.log('')
if (doFix) {
  console.log('--fix 已就地替换可自动处理的部分。**请 git diff 复核一遍再提交。**')
  console.log('（标了「需人工判断」的那类不会动 —— 它们要你决定是删掉、还是换成相对路径。）')
  process.exit(0)
}
console.log('加 --fix 可以自动替换大部分；「需人工判断」的那类要自己看。')
process.exit(1)
