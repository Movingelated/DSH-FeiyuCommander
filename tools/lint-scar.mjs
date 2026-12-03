#!/usr/bin/env node
// lint-scar.mjs -- 把这一周踩过的失败模式做成可执行的检查。
//
// 为什么要有它：本项目一天内查出十余个 bug，其中六个是同一个形状——代码在、
// 语法过、日志不报错，但真实场景里一次都没执行。它们全是靠「实测数据对不上」
// 发现的，`lua-check` 和 `node --check` 一条都看不见。
//
// 每一条规则都对应一次真实事故。规则编号即事故编号，改规则前先读那条事故。
//
// ===========================================================================
// 设计原则：报警之前先打印上下文，不要只报命中数
// ===========================================================================
//
// 2026-12-01 一天里，同一个形状骗了四次：
//
//   1. 摘掉细路径后用 grep 确认残留，`AI_ExecOrder` 命中 2 处 —— 以为还在，
//      其实两处都是注释。
//   2. 加 L005 时用 `"pcall(AI_ApplyAbilityIntent)" in raw` 做存在性判断，
//      匹配到了别人写的注释里的那个字符串，于是跳过了真正的补丁。
//   3. 「9 个动词」还在 —— 查下来三处全是「曾经有…已移除」的历史说明。
//   4. 「细路径」还在 —— 三条全是「曾经…已移除」。
//
// 共同点：**把「某个词出现过」当成了「那种做法还在」。**
// 而这个词出现在历史注释里时，检查会给出和事实相反的结论。
//
// ⇒ 所以本文件的规矩：
//
//   · 任何「名字/关键词」类规则，命中时必须带出**它所在的整句或上下文**，
//     让人一眼看出是用法还是历史说明。只报 `foo  3 次` 是不够的。
//   · 任何「存在性」判断，必须用**剥过注释的代码**，不能用原文。
//     stripLuaComments() 就是为这个准备的。
//   · 规则常量为 0 时要问一句：**它是真的干净，还是这条规则根本没生效？**
//     写规则时先塞一个假样本证明能抓到 —— 不做这一步的规则等于没有。
//     实例：L006 第一版恒为 0，因为注释提取条件写错了；它看起来「通过了」。
//
// ===========================================================================
//
// 用法：
//   node tools/lint-scar.mjs <file.scar>
//   node tools/lint-scar.mjs <file.scar> --only L001,L003
//   node tools/lint-scar.mjs <file.scar> --json
//
// 退出码：0 = 无高严重度问题；1 = 有；2 = 用法错误

import fs from 'node:fs'

// ---------------------------------------------------------------------------
// 把注释剥掉再做语法分析。这一步不能省：L002 第一版把注释里提到的字段名
// 算成了「被读取」，于是 p7 已经修好的 canCommandLocal 依然报错。
// 保留行号：注释换成等长空格，行数不变。
// ---------------------------------------------------------------------------
function stripLuaComments(text) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      // 行注释：-- 到行尾（不处理字符串里的 --，够用）
      const idx = line.indexOf('--')
      if (idx < 0) return line
      return line.slice(0, idx) + ' '.repeat(line.length - idx)
    })
    .join('\n')
}

// ---------------------------------------------------------------------------
// 把字符串字面量的【内容】掩成空格，长度不变（L009 用）。
//
// 为什么需要它：这个文件里就有一行日志把引擎 API 的名字写进了引号 ——
//
//     print("[AI] BUILD/ABILITY SKIPPED: multiplayer. AIPlayer_PushScoreMultiplier"
//         .. " and the ability toggles are LOCAL-ONLY -- the peer cannot apply them,")
//
// 名字出现在引号里那是**一句话**，不是一次调用。只剥注释的话它会被当成一个调用点
// （那一处恰好落在有守卫的函数里，但那是运气，不是判据）。
//
// 只处理同一行里成对的 "..." / '...'（含反斜杠转义）；[[ ]] 长字符串不处理 ——
// 本文件没有拿它写代码，这个前提和 stripLuaComments 不处理块注释是同一类近似。
// 已知边界：一行里引号不成对时（跨行字符串），该行剩余部分会被整段掩掉。
// ---------------------------------------------------------------------------
function maskLuaStrings(line) {
  let out = ''
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === null) {
      if (ch === '"' || ch === "'") quote = ch
      out += ch
      continue
    }
    if (ch === '\\') {
      // 转义符连同被转义的字符一起掩掉，长度保持不变。
      out += ' '
      if (i + 1 < line.length) {
        out += ' '
        i++
      }
      continue
    }
    if (ch === quote) {
      quote = null
      out += ch
      continue
    }
    out += ' '
  }
  return out
}

// ---------------------------------------------------------------------------
// lint:ack —— 已知且有意保留的命中。
//
// 规则不应该是"永远为零"。有些命中是**设计上的死路**：闸门变量没有写者，因为
// 那条路本来就不打算启用；删掉它会抹掉「这个探针原本想测什么」的记录。对这种
// 不是要修、而是要记住的命中，在被命中行的【上一行】或【同一行】写：
//
//     -- lint:ack L002 闸门没有写者，这段是设计上的死路，见 AI_ResetLocalState
//
// 规则编号必须出现在标记里（只 ack 你真正看过的那一条）。这样新出现的同型
// 问题不会被旧标记一起放过。
// ---------------------------------------------------------------------------
function ackedLine(lines, lineNo, ruleId) {
  // lineNo 是 1-based。窗口取 10 行：说明性注释往往有好几行，把标记写在那段
  // 说明的开头是最自然的写法，而命中行在说明的末尾。
  // 只认「标记里明确写了这条规则编号」的，所以一条旧标记不会放过新问题。
  for (let probe = lineNo; probe >= Math.max(1, lineNo - 10); probe--) {
    const l = lines[probe - 1]
    if (!l || l.indexOf('lint:ack') < 0) continue
    const m = /lint:ack((?:\s+L\d+)*)/.exec(l)
    if (m && m[1] && m[1].includes(ruleId)) return true
  }
  return false
}

// 引擎 API 前缀。只有这些出现在 pcall 的第一个参数位时，L001 才成立 ——
// 因为只有引擎会用「返回 false 而不抛异常」的方式拒绝命令。
const ENGINE_API =
  /^(LocalCommand_|AIPlayer_|Encounter_|SGroup_|EGroup_|Entity_|Player_|World_|BP_|Core_|Misc_|Util_|SCMD_|STANCE_|FOW_|WinCondition_)/

const RULES = {
  // ---------------------------------------------------------------------
  // L001  pcall 的状态被当成「引擎接受了这条命令」
  //
  // pcall(f, ...) 的返回值只说明「调用有没有抛异常」。引擎拒绝一条命令时
  // 通常返回 false 而不抛异常，所以 `ok = pcall(...)` 恒为 true。
  //
  // 事故 2026-12-01：attackpos / attack / stop 三个动词都这么写，attackpos
  // 的 fallback 分支因此是死的，日志永远报 ok=true。attackmove 修好后，
  // 另外三个在同一个函数里一字未改，又躺了一轮。
  //
  // 判据收紧后的形态（第一版误报 20 处，全是 `pcall(function() ... end)`）：
  //   · 只有 pcall 的【第一个参数是引擎 API 标识符】才报
  //   · `pcall(function() ... end)` 是「best effort 吞异常」，合法，不报
  //   · 多返回值形式 `local a, b = pcall(...)` 是对的，不报
  // ---------------------------------------------------------------------
  L001: {
    severity: 'high',
    title: 'pcall 的状态被当成「引擎接受了这条命令」',
    find(text) {
      const out = []
      const lines = stripLuaComments(text).split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        // 找 `pcall(IDENT` 形态
        const re = /pcall\s*\(\s*([A-Za-z_]\w*)/g
        let m
        re.lastIndex = 0
        while ((m = re.exec(line)) !== null) {
          const target = m[1]
          if (target === 'function') continue // 包装块，合法
          if (!ENGINE_API.test(target)) continue // 本地函数，合法

          // 这行是不是把 pcall 的结果赋给了一个「成功标志」？
          const prefix = line.slice(0, line.indexOf('pcall'))
          const assign = /(\w+)\s*=\s*$/.exec(prefix)
          const isMultiRet = /,\s*\w+\s*=\s*$/.test(prefix)
          if (!assign || isMultiRet) continue
          const name = assign[1]
          out.push({
            line: i + 1,
            text: `${name} = pcall(${target}, ...)   ← 恒为 true；要取第二个返回值`,
          })
        }
      }
      return out
    },
  },

  // ---------------------------------------------------------------------
  // L002  _local.X 被读取但从未赋值
  //
  // 事故 2026-12-01：`_local.legacyDrive` 全文只有读取点
  // （`if _local.legacyDrive ~= true then return end`），零个赋值点。于是
  // 它恒为 nil，紧随其后的 234 行是不可达死代码。
  //
  // 事故 2026-12-01（同类）：`_local.stance` 只在 LEGACY 解析器里被赋值，
  // 而那条路径在 feiyuOn 为真时提前 return 了，闸门永远不成立。
  //
  // 判据：剥掉注释后，`_local.NAME` 有读取点、但没有 `_local.NAME =` 赋值点，
  // 也不在 `_local = { ... }` 字面量里。
  // ---------------------------------------------------------------------
  L002: {
    severity: 'high',
    title: '_local 字段被读取但从未赋值（闸门恒为初值）',
    find(text) {
      const code = stripLuaComments(text)
      const lines = code.split('\n')
      const rec = new Map()
      const readRe = /_local\.(\w+)/g
      for (let i = 0; i < lines.length; i++) {
        let m
        readRe.lastIndex = 0
        while ((m = readRe.exec(lines[i])) !== null) {
          const name = m[1]
          const after = lines[i].slice(m.index + m[0].length)
          const isAssign = /^\s*=(?!=)/.test(after)
          const r = rec.get(name) || { name, read: 0, assign: 0, firstRead: i + 1 }
          if (isAssign) r.assign++
          else r.read++
          rec.set(name, r)
        }
      }
      // 字面量初始化
      const litInit = new Set()
      const lm = /_local\s*=\s*\{([\s\S]*?)\n\}/m.exec(code)
      if (lm) {
        for (const k of lm[1].match(/(\w+)\s*=/g) || []) litInit.add(k.replace(/\s*=.*/, ''))
      }
      const out = []
      for (const r of rec.values()) {
        if (r.read > 0 && r.assign === 0 && !litInit.has(r.name)) {
          out.push({
            line: r.firstRead,
            text: `_local.${r.name} 被读 ${r.read} 次、赋值 0 次`,
          })
        }
      }
      out.sort((a, b) => a.line - b.line)
      return out
    },
  },

  // ---------------------------------------------------------------------
  // L003  编队/实体遍历用 `== nil then break end` 截断
  //
  // SGroup_Count 会把「已消亡的槽位」也算进去（官方文档），所以
  // SGroup_GetSquadAt 返回 nil 是正常的，单个 nil 不能当「列表结束」。
  //
  // 事故 2026-12-01：这条纪律模组自己在注释里写着，但全文 28 处仍是老写法。
  // 后果最重的三处：AI_AIArmyCentroid（敌人 n 少报）、AI_ApplyTargetOrder
  // （只有半个军队被收进 Encounter）、AI_ScanEnemy（敌人数少报）。
  // ---------------------------------------------------------------------
  L003: {
    severity: 'medium',
    title: '编队/实体遍历在第一个空槽就停（应容忍连续若干洞）',
    find(text) {
      const out = []
      const lines = stripLuaComments(text).split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (!/(SGroup_GetSquadAt|EGroup_GetEntityAt)\s*\(/.test(lines[i])) continue
        for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
          if (/holes\s*[><=]/.test(lines[j])) break // 已改成洞计数
          if (/==\s*nil\s+then\s+break\s+end/.test(lines[j])) {
            out.push({ line: j + 1, text: lines[j].trim() + `   ← 遍历起于第 ${i + 1} 行` })
            break
          }
        }
      }
      return out
    },
  },

  // ---------------------------------------------------------------------
  // L005  实验代码留在正式版里
  //
  // 事故背景（2026-12-01，用户亲口提醒）：以前出现过"实验临时加的代码没摘除，
  // 结果造成 bug"。而这个问题不可能靠记性解决 —— 实验当时是合理的，摘除的
  // 那一刻是几小时/几天之后，中间的上下文早就没了。
  //
  // 所以用标记 + 拦提交：
  //   · 任何标了 `@EXP` 的行都会被这条规则报出来
  //   · 它在提交时【默认拦截】（severity=high），所以实验代码不可能悄悄进历史
  //   · 确有必要留在正式版（比如一个长期开关），就写：
  //         -- lint:ack L005 <为什么这个必须留>
  //
  // 标记写法（三个都认）：
  //   -- @EXP 一句话说明
  //   -- @EXP: 一句话说明
  //   freemove(EXP)          <- 注册表里那种写法也认
  //
  // 为什么不用更宽松的"实验"/"临时"这类中文词：文件里本来就有很多"实测"
  // 注释，中文词会误报几十处，规则一旦吵闹就会被 ack 掉，等于没有。
  // ---------------------------------------------------------------------
  L005: {
    severity: 'high',
    title: '实验代码留在正式版里（用 @EXP 标记，摘除后删除标记）',
    find(text) {
      const out = []
      const lines = text.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (/@EXP\b/.test(line) || /\(EXP\)/.test(line)) {
          out.push({ line: i + 1, text: line.trim().slice(0, 110) })
        }
      }
      return out
    },
  },

  // ---------------------------------------------------------------------
  // L006  一个名字在注释里还在、在代码里已经没了
  //
  // 事故 2026-12-01（同一天，第三次被自己骗）：摘掉细路径之后用 grep 确认
  // 残留，`AI_ExecOrder` 命中 2 处 —— 以为函数还在，其实两处都是注释，
  // 实现已经被删了。
  //
  // 更早的同型：《检查"代码在不在"时，注释会骗你》。当时我往 linter 里加
  // L005，存在性判断用的 `"pcall(AI_ApplyAbilityIntent)" in raw` 匹配到了
  // 她写的**注释**里的那个字符串，于是跳过了真正的补丁。
  //
  // ⇒ 判据：剥掉注释之后代码里出现 0 次、但注释里出现 ≥1 次的名字。
  //
  // 这不是「必须为零」的规则 —— 有些名字就是该留在历史说明里（比如
  // 「这里原本有 feiyu_squad」）。所以它报的是**提示**：这些名字现在
  // 只存在于叙述中，别拿 grep 的命中数当它还在的证据。
  //
  // 只查长得像函数/API 的名字（至少一个大写字母 + 下划线，或全大写下划线），
  // 避免把普通英文单词当成标识符。
  // ---------------------------------------------------------------------
  L006: {
    severity: 'low',
    title: '名字只在注释里出现、代码里已经没有了（grep 会骗你）',
    find(text) {
      const code = stripLuaComments(text)
      const rawLines = text.split(/\r?\n/)
      const codeLines = code.split('\n')

      // 收集注释文本。
      //
      // stripLuaComments 把注释换成【等长空格】保住行号，所以长度永远相等 ——
      // 第一版用 `r.length > c.length` 判断，于是永远收集不到注释，规则恒为 0。
      // 正确做法：逐字符比对，r 有字而 c 是空格的位置就是注释。
      const commentText = []
      for (let i = 0; i < rawLines.length; i++) {
        const r = rawLines[i]
        const c = codeLines[i] || ''
        let buf = ''
        for (let k = 0; k < r.length; k++) {
          if (c[k] === ' ' && r[k] !== ' ') buf += r[k]
          else if (buf) { commentText.push(buf); buf = '' }
        }
        if (buf) commentText.push(buf)
      }
      const commentBlob = commentText.join('\n')

      // 只查【本项目自己的】名字。引擎 API（Squad_FromID / Core_* / FOW_* …）
      // 在注释里被引用是正常的 —— 文件里本来就有大量「测量过但没用」的 API 注记。
      // 第一版不设前缀，24 处里只有 3 处有价值，其余全是噪音。
      //
      // 本项目前缀：AI_（模组自己的函数）、AIAssistant_、feiyu_（插件侧）。
      const OWNED = /^(AI_|AIAssistant_|feiyu_|AI)/
      const NAME_RE = /\b(AI[A-Za-z0-9]*(?:_[A-Za-z0-9]+)+|feiyu_[A-Za-z0-9_]+)\b/g

      const inComment = new Map()
      let m
      NAME_RE.lastIndex = 0
      while ((m = NAME_RE.exec(commentBlob)) !== null) {
        const n = m[1]
        if (n.length < 6) continue
        if (!OWNED.test(n)) continue
        inComment.set(n, (inComment.get(n) || 0) + 1)
      }

      const out = []
      for (const [name, cnt] of inComment) {
        // 代码里出现过吗（ 边界，避免子串误判）
        const codeRe = new RegExp('\\b' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b')
        if (codeRe.test(code)) continue
        // 找到它第一次出现的注释行号
        let line = 0
        for (let i = 0; i < rawLines.length; i++) {
          if (rawLines[i].includes(name) && !(codeLines[i] || '').includes(name)) {
            line = i + 1
            break
          }
        }
        // 带上下文，不只报次数 —— 见文件头的设计原则。
        // 「曾经有…已移除」是合理的历史说明；「应该用它去做…」才是该修的。
        let ctx = ''
        for (let i = 0; i < rawLines.length; i++) {
          const idx = rawLines[i].indexOf(name)
          if (idx < 0) continue
          if ((codeLines[i] || '').indexOf(name) >= 0) continue
          const s = Math.max(0, idx - 24)
          const e = Math.min(rawLines[i].length, idx + name.length + 34)
          ctx = rawLines[i].slice(s, e).trim()
          break
        }
        out.push({
          line,
          text: `${name}  只在注释里 ${cnt} 次、代码里 0 次` + (ctx ? `  │ ${ctx}` : ''),
        })
      }
      out.sort((a, b) => a.line - b.line)
      return out
    },
  },

  // ---------------------------------------------------------------------
  // L004  函数定义了但零调用点
  //
  // 事故 2026-12-01：AI_CollectArmy / AI_AdvanceAge / AI_ProbeWorldNearTC
  // 三个函数零调用点；另外七个函数的唯一调用点在 legacyDrive 死代码里。
  // ---------------------------------------------------------------------
  L004: {
    severity: 'low',
    title: '函数定义了但没有任何调用点',
    find(text) {
      const out = []
      const lines = stripLuaComments(text).split('\n')
      const defs = []
      for (let i = 0; i < lines.length; i++) {
        const m = /^\s*function\s+([A-Za-z_]\w*)\s*\(/.exec(lines[i])
        if (m) defs.push({ name: m[1], line: i + 1 })
      }
      const CALLBACK = /^(Mod_|Core_|On|AIAssistant_Tick$)/
      for (const d of defs) {
        if (CALLBACK.test(d.name)) continue
        let refs = 0
        for (let i = 0; i < lines.length; i++) {
          if (i + 1 === d.line) continue
          if (lines[i].includes(d.name)) refs++
        }
        if (refs === 0) out.push({ line: d.line, text: `function ${d.name}()   ← 零调用点` })
      }
      return out
    },
  },

  // ---------------------------------------------------------------------
  // L007  it 上被写入的字段没进「跨 re-parse 搬运清单」
  //
  // 事故 2026-12-01：AI_ReloadPlayerIntents 每个 pass 为每个玩家**重建** it 表
  // （AI_ParsePlayerIntent 返回的是一张全新的表），靠一小段搬运清单把
  // 「已经做过什么」搬到新表上：
  //
  //     it.p = old.p                          it.aip = old.aip
  //     it.lastTargetKey = old.lastTargetKey  it.enc = old.enc
  //     it.buildApplied = old.buildApplied    it.abilitiesApplied = old.abilitiesApplied
  //
  // buildApplied 漏搬过一次，后果不是「少记一个数」：PushScoreMultiplier 每个
  // pass 重推、PopScoreMultiplier 一次都没执行 —— 于是设过的分数倍率再也撤不
  // 回来，文件里承诺的「strictly additive and reversible」从来没有成立过。
  // 同型的还有 abilitiesApplied（ability 开关一样撤不掉）。
  //
  // 判据（一律用剥过注释的代码，见文件头原则 ②）：
  //   1. 用锚点 `it.lastTargetKey = old.lastTargetKey` 找到搬运块，再顺着上下
  //      收集连续的 `it.X = old.X`（中间夹的解释性注释行要跨过去 —— 事故 2026-12-01
  //      那天，夹在 p/aip 和 lastTargetKey 中间的就是一段 14 行注释）
  //   2. 收集全文 `it.X =` 形态的写入点
  //   3. 报「被写入、既不在搬运清单、也不在每-pass-重算排除表」的字段
  //
  // 为什么 severity 是 low、为什么它必然报表：这条规则的目的**不是清零**，
  // 是让每次给 it 加字段的人被迫想一次「这个字段每 pass 重算，还是它记录的是
  // 已经做过什么」。所以每个命中都带出「它在哪一行被写」的上下文（原则 ①）。
  //
  // 和 L006 第一版同一个坑，所以这里预埋了自诊断：**找不到搬运块锚点时它不报 0**，
  // 而是报一条「本规则这次一条都没查」。否则哪天 lastTargetKey 改了名，这条规则
  // 就悄悄变成恒为 0 —— 看起来「通过了」，实际死了。
  //
  // 已知近似（写在这里，免得下一个人把它当精确分析）：
  //   · `it` 一律当成 intent 表（本文件 9 处 `it` 全部是 _local.intents 的元素）；
  //   · 写子表的不管（it.buildMult[cat] = n 不是 it.X =）；
  //   · 光「赋值」不算搬 —— 清单只认 `= old.X` 那种形态，`it.X = 0` 是重置，
  //     重置漏搬正是这条规则要报的东西。
  // ---------------------------------------------------------------------
  L007: {
    severity: 'low',
    title:
      'it 字段被写、但不在跨 re-parse 搬运清单（自己判：每 pass 重算→不必搬；记录"已做过什么"→必须搬）',
    find(text) {
      const lines = stripLuaComments(text).split('\n')

      // ---- 1) 搬运块：锚点 + 上下收集 --------------------------------
      const ANCHOR = /\bit\.lastTargetKey\s*=\s*old\.lastTargetKey\b/
      let anchor = -1
      for (let i = 0; i < lines.length; i++) {
        if (ANCHOR.test(lines[i])) {
          anchor = i
          break
        }
      }
      if (anchor < 0) {
        // 自诊断：宁可吵一句，也不要静默恒为 0（文件头原则 ③）。
        return [
          {
            line: 1,
            text: '找不到搬运块锚点 `it.lastTargetKey = old.lastTargetKey` —— 本规则这次一条都没查，别当成"干净"',
          },
        ]
      }

      const carried = new Map() // field -> 它在清单里的行号（不参与判定，留着方便手工核对）
      const isItAssign = (i) => /\bit\s*\.\s*\w+\s*=(?!=)/.test(lines[i])
      const takeCarried = (i) => {
        const m = /\bit\.(\w+)\s*=\s*old\.\w+/.exec(lines[i])
        if (!m) return false
        if (!carried.has(m[1])) carried.set(m[1], i + 1)
        return true
      }
      takeCarried(anchor)
      // 只在「it.X = … 语句 + 注释」这个连续块里收集；碰到 end / if / for 就停。
      // 注意收集条件是 `= old.X`：块里出现的 `it.X = 0` 属于重置，不追加进清单
      // （但它仍是「被写入」，后面第 3 步会照报）。
      const walk = (from, step) => {
        for (let i = from, guard = 0; i >= 0 && i < lines.length && guard < 40; i += step, guard++) {
          if (lines[i].trim() === '') continue // 注释被剥成等长空格，跨过去
          if (!isItAssign(i)) break // end / if / for → 清单到此为止
          if (!takeCarried(i)) continue // it.X = 0 这类重置：不搬，但也不算块结束
        }
      }
      walk(anchor - 1, -1)
      walk(anchor + 1, +1)

      // ---- 2) 每 pass 必然重算，不需要搬 ------------------------------
      const PER_PASS = new Set(
        (
          'idx p aip gather pose weight targetKind targetX targetZ targetPlan ' +
          'targetLeash targetRange buildMult abilities abilitiesApplied stages ' +
          'stageCount stageCountResolved stageErrors applyAtTick enabled fromNet ' +
          'netTick applied'
        )
          .trim()
          .split(/\s+/),
      )

      // ---- 3) it.X = 写入点 -----------------------------------------
      const writes = new Map() // field -> [lineNo, ...]
      const wRe = /\bit\.(\w+)\s*=(?!=)/g
      for (let i = 0; i < lines.length; i++) {
        wRe.lastIndex = 0
        let m
        while ((m = wRe.exec(lines[i])) !== null) {
          const f = m[1]
          if (!writes.has(f)) writes.set(f, [])
          writes.get(f).push(i + 1)
        }
      }

      const out = []
      for (const [f, at] of writes) {
        if (carried.has(f)) continue
        if (PER_PASS.has(f)) continue
        const first = at[0]
        // 带上下文，不只报次数 —— 见文件头的设计原则 ①。
        const ctx = (lines[first - 1] || '').trim().slice(0, 120)
        out.push({
          line: first,
          text:
            `it.${f}  被写 ${at.length} 次（行 ${at.slice(0, 4).join(',')}` +
            `${at.length > 4 ? ',…' : ''}）、不在搬运清单  │ ${ctx}`,
        })
      }
      out.sort((a, b) => a.line - b.line)
      if (out.length > 0) {
        // 收尾提示。main() 只打印 hits 的 text，所以挂在最后一条上（19 = 缩进列宽）。
        out[out.length - 1].text +=
          '\n' +
          ' '.repeat(19) +
          '⟵ 这些字段如果每 pass 重算就不必搬；如果它记录的是「已经做过什么」，就必须加进搬运清单'
      }
      return out
    },
  },

  // ---------------------------------------------------------------------
  // L008  直接读 parts[N] 的读取点没走 numAt / strAt 的空哨兵处理
  //
  // 事故 2026-12-01：广播载荷用 `|` 分隔 12 个字段，**空值写成 `-` 哨兵**
  // （AI_IntentPayload 这么写不是随意：AI_Split 用的是 ([^|]+)，空字段会被整段
  // 丢掉，后面所有索引集体左移）。解码端第 6/7/9/10 段走 numAt、第 8/11/12 段
  // 走 strAt —— 这两个函数把 "-" 剔成 nil。但第 3/5 段还是老写法：
  //
  //     if pose ~= nil and pose ~= "" then it.pose = pose end
  //
  // 它不认 "-"，于是收到 `-` 时 it.pose = "-"，然后真的拿 "-" 去调引擎：
  //   · AIPlayer_SetStrategicBaseIntention(p, "-", w) 被真的调用过 —— 本地文件
  //     那条路径从不这么干，于是两台机器行为不一致；
  //   · AI_NormalizePose 在这条路上一次都没被问过，拼错的 pose 名静悄悄进了引擎；
  //   · targetKind = "-" 同时废掉「没变就不动」的短路和 none/hold 判断，
  //     "TGT pN: cannot resolve" 每 120 tick 刷一条，把真正的失败淹了。
  //
  // 判据（剥过注释）：收集 numAt(N) / strAt(N) 的调用索引，再找所有
  // `parts[数字]` 的**直接读取点**，报那些没经过助手的读取点。
  //
  // 为什么按【读取点】报、而不是按【索引】只报一次：第 3/5 段的病是
  // 「同一个字段别的段都走了助手，就这一处漏了」，所以每一处直接读都值得看一眼
  // —— 索引 N 仍然写在每条输出里。按索引报的话，一条新加的 `parts[7]` 会因为
  // 别处有 numAt(7) 而完全不报，等于放过新的漏点。
  //
  // parts[1] / parts[2] 排除：头部两个字段不走哨兵协议（AI_OnBroadcastMessage
  // 里是 tonumber(parts[1]) 取玩家号、AI_Split(parts[2], ",") 再拆资源四元组）。
  // **代价如实写在这里：索引 1 和 2 这条规则一并不查。**
  //
  // 看不见的形态（静态分析的上限，别把 0 当证明）：
  //   · parts[i] 变量下标（numAt/strAt 自己体内的 parts[n] 就是这种）；
  //   · 先 local p3 = parts[3] 再读别名 —— 这里只认字面量下标；
  //   · 本规则为 0 的两种解释：① 解码端已经全部走 numAt/strAt（真干净）；
  //     ② 这段解码的数组改名了、不再叫 parts（规则失效）。扫一眼 AI_Split(...)
  //     附近还有没有 parts[ 就知道是哪一种。
  // ---------------------------------------------------------------------
  L008: {
    severity: 'low',
    title: '直接读 parts[N]，没走 numAt / strAt 的空哨兵处理（收到 "-" 会当成真值）',
    find(text) {
      const lines = stripLuaComments(text).split('\n')

      // ---- 1) 助手都覆盖了哪些索引 -----------------------------------
      const numAt = new Set()
      const strAt = new Set()
      for (let i = 0; i < lines.length; i++) {
        let m
        const rn = /\bnumAt\s*\(\s*(\d+)\s*\)/g
        while ((m = rn.exec(lines[i])) !== null) numAt.add(Number(m[1]))
        const rs = /\bstrAt\s*\(\s*(\d+)\s*\)/g
        while ((m = rs.exec(lines[i])) !== null) strAt.add(Number(m[1]))
      }
      const hasHelper = numAt.size > 0 || strAt.size > 0

      // ---- 2) parts[N] 的直接读取点 ----------------------------------
      const out = []
      const seen = new Set() // 同一行的同一索引只报一次（老形态那一行会出现 3 次 parts[5]）
      const rd = /\bparts\s*\[\s*(\d+)\s*\]/g
      for (let i = 0; i < lines.length; i++) {
        rd.lastIndex = 0
        let m
        while ((m = rd.exec(lines[i])) !== null) {
          const n = Number(m[1])
          if (n <= 2) continue // 头部字段，见上面的说明（代价已写明）
          const key = `${i}:${n}`
          if (seen.has(key)) continue
          seen.add(key)

          const helper = numAt.has(n) ? `numAt(${n})` : strAt.has(n) ? `strAt(${n})` : null
          const why = helper
            ? `这一处绕过了 ${helper}（别处有，说明同一个字段的老写法漏了一处）`
            : hasHelper
              ? `第 ${n} 段全文没有 numAt(${n}) / strAt(${n})`
              : `本文件根本没有 numAt / strAt，第 ${n} 段完全没有空哨兵处理`

          // 老形态单独点出来：它就是 2026-12-01 那次事故的写法。
          const legacy =
            new RegExp(`parts\\s*\\[\\s*${n}\\s*\\]\\s*~=\\s*nil`).test(lines[i]) &&
            /~=\s*(''|"")/.test(lines[i])

          // 带上下文，不只报次数 —— 见文件头的设计原则 ①。
          const ctx = lines[i].trim().slice(0, 120)
          out.push({
            line: i + 1,
            text:
              `parts[${n}] 直接读  │ ${ctx}   ← ${why}` +
              (legacy ? '  ← 老形态：只认 nil / 空串，不认 "-"' : ''),
          })
        }
      }
      out.sort((a, b) => a.line - b.line)
      return out
    },
  },

  // ---------------------------------------------------------------------
  // L009  生产函数里「局部改引擎」没有守卫（多人局必掉同步）
  //
  // 事故 2026-12-01，一天里同一个形状出现两次，第二次是修完第一次之后才发现的：
  //
  //   v20  发现 build 走 AIPlayer_PushScoreMultiplier。这类调用改的是【本机】那份
  //        AI 状态 —— 多人局里只有托管该 AI 的那台机器执行得到，另一台看不见，
  //        两边的 AI 从此对同一个局面做不同决策，几分钟后掉同步。于是给
  //        AI_ApplyBuildIntent / AI_ApplyAbilityIntent 加了多人守卫，以为干净了。
  //   v21  真机日志才发现 tick 14 有个 BUILDPROBE 自己跑起来，把 17 个
  //        default_*_utility 各 push 1.01 再 pop —— 它从旁边捅了一刀，5 分钟后
  //        掉同步。只能把那一批 AI_Probe* 全部接上 AI_ProbesAllowed 总开关。
  //
  // ⇒ 危险不在「写错了」，而在「漏了一处没人看见」。人眼数不准，得让机器数。
  //
  // 判据（剥注释 + 掩字符串，见文件头原则 ②）：
  //   1. 找五个会改引擎 AI 状态的调用点：
  //        AIPlayer_PushScoreMultiplier        AIPlayer_PopScoreMultiplier
  //        AIPlayer_PushUnitTypeScoreMultiplier
  //        AIPlayer_SetAbilityPriorityOverride
  //        AIPlayer_SetAllowResourceGatheringOutsideLeash
  //      名字后面【不要求】跟 `(`：真机里是 `pcall(AIPlayer_X, ...)` 和
  //      `local o1, r1 = pcall(AIPlayer_X,` 两种写法，都是真调用。
  //   2. 向上找最近的具名函数 `function NAME`（匿名 `function()` 跳过 —— 它属于
  //      外层那个具名函数，而那正是该检查的对象）。
  //   3. 那个函数的【函数体】里有没有 AI_IsMultiplayer / AI_ProbesAllowed。
  //   4. 没有 ⇒ 报，并把调用行原文、函数名、函数区间、守卫缺失一起带出来（原则 ①）。
  //
  // 豁免：函数名以 AI_Probe / AI_Setup 开头的一律不报。探针是单人工具，已经被
  // AI_ProbesAllowed 挡在门外；不豁免的话 15 个探针 × 十几个调用 = 两百条噪音，
  // 规则一旦吵闹就会被 ack 掉，等于没有。
  //
  // ⚠️ 允许的假阳性（这条规则是「让人去看一眼」，不是「判死刑」）：守卫可能在
  //    【调用方】上 —— AI_ApplyBuildIntent 就是被 AI_ApplyIntents 里的
  //    `if AI_IsMultiplayer() then ... else ... end` 挡掉的，本函数内当然看不到。
  //    看到这种命中先去确认调用方，确认安全就写 -- lint:ack L009 <为什么>。
  //
  // 探针豁免的兜底（v21 的真正教训）：豁免的依据是「探针已经被 AI_ProbesAllowed
  // 挡住了」。而 v21 事故里这个依据当时并不成立 —— BUILDPROBE 自己跑了起来。
  // 所以再补一条按【函数】而非按【调用】计的检查：一个 AI_Probe* 里有目标调用、
  // 自己却没有总开关，那它就是能捅进多人局的那一刀。每个这样的探针只报一行，
  // 200 条噪音不会回来。
  //
  // 看不见的形态（静态分析的上限，别把 0 当证明）：
  //   · 别名：`local f = AIPlayer_PushScoreMultiplier` 之后调 f(...) —— 只认原名；
  //   · 守卫只按「关键词在不在本函数体里」判，不做控制流分析：`if false then
  //     AI_IsMultiplayer() end` 这种也算数。方向是漏报，不是误报；
  //   · 内层【具名】函数里的守卫不算外层的守卫（见 hasGuard），但内层【匿名】
  //     function() 没有单独建区间 —— 写在回调里的守卫会被当成外层的；
  //   · 函数体边界按缩进约定推定（顶层函数收在列 0 的 `end`；行尾就是 `end` 的
  //     单行函数按一行算）。写法一变边界就可能偏 —— 于是本规则在【一个 function
  //     都找不到】时会报一条「这次一条都没查」，而不是安静地返回 0（原则 ③）；
  //   · 块注释 --[[ ... ]] 不在 stripLuaComments 的处理范围内（全文件同一前提）。
  // ---------------------------------------------------------------------
  L009: {
    severity: 'high',
    title: '生产函数里改了引擎 AI 状态却没守卫（只有托管机能生效 → 多人局掉同步）',
    find(text) {
      const rawLines = text.split(/\r?\n/)
      const code = stripLuaComments(text).split('\n').map(maskLuaStrings)

      const MUTATOR =
        /\b(AIPlayer_(?:PushScoreMultiplier|PopScoreMultiplier|PushUnitTypeScoreMultiplier|SetAbilityPriorityOverride|SetAllowResourceGatheringOutsideLeash))\b/g
      const GUARD = /\bAI_(?:IsMultiplayer|ProbesAllowed)\b/
      const PROBE = /^AI_(?:Probe|Setup)/

      // ---- 1) 函数定义表 ----------------------------------------------
      // 具名的都收（含 `local function X`）：判据说的是「向上找最近的 function」，
      // 局部函数如果自己就是被漏掉守卫的那一层，更该点名。
      const DEF = /^(\s*)(?:local\s+)?function\s+([A-Za-z_][\w.:]*)\s*\(/
      const defs = []
      for (let i = 0; i < code.length; i++) {
        const m = DEF.exec(code[i])
        if (m) defs.push({ name: m[2], at: i + 1, indent: m[1].length, end: 0 })
      }
      if (defs.length === 0) {
        // 自诊断（原则 ③）：定义语法一变，「向上找函数」就全部落空，本规则会安静
        // 地报 0 —— 那和「真的干净」长得一模一样。
        return [
          {
            line: 1,
            text: '本文件里一个 `function NAME(` 都找不到 —— L009 这次一条都没查，别当成"干净"',
          },
        ]
      }

      // ---- 2) 每个函数的区间 ------------------------------------------
      // 顶层函数收在列 0 的 end；单行函数（行尾就是 end）只占一行。
      // 缩进的具名函数收在缩进不比自己深的 end，越界时收在外层函数末尾。
      const wsLen = (s) => /^\s*/.exec(s)[0].length
      const col0 = defs.filter((d) => d.indent === 0)
      for (let k = 0; k < col0.length; k++) {
        const d = col0[k]
        const stop = k + 1 < col0.length ? col0[k + 1].at - 1 : code.length
        if (/\bend\s*$/.test(code[d.at - 1])) {
          d.end = d.at // 单行函数：function AI_X() ... end
          continue
        }
        d.end = stop
        for (let i = d.at; i < stop; i++) {
          if (/^end\b/.test(code[i])) {
            d.end = i + 1
            break
          }
        }
      }
      for (const d of defs) {
        if (d.indent === 0) continue
        let outer = null
        for (const c of col0) if (c.at < d.at) outer = c
        const stop = outer ? outer.end : code.length
        d.end = stop
        for (let i = d.at; i < stop; i++) {
          if (/^\s*end\b/.test(code[i]) && wsLen(code[i]) <= d.indent) {
            d.end = i + 1
            break
          }
        }
      }

      // 最近的、真的把这一行包在里面的具名函数（倒序 = 由内向外）。
      const enclosing = (lineNo) => {
        for (let k = defs.length - 1; k >= 0; k--) {
          const d = defs[k]
          if (d.at <= lineNo && lineNo <= d.end) return d
        }
        return null
      }
      const hasGuard = (d) => {
        // 嵌套的具名函数里的守卫【不算这个函数的守卫】：写在内层 helper 里的
        // `if not AI_IsMultiplayer()` 管不到外层的调用点。只认严格包含、且边界
        // 已经判定出来的内层函数（c.end < d.end）。
        const inner = defs.filter((c) => c.at > d.at && c.end < d.end)
        for (let i = d.at - 1; i < d.end && i < code.length; i++) {
          let inInner = false
          for (const c of inner) {
            if (i >= c.at - 1 && i <= c.end - 1) {
              inInner = true
              break
            }
          }
          if (inInner) continue
          if (GUARD.test(code[i])) return true
        }
        return false
      }

      // ---- 3) 调用点 ---------------------------------------------------
      const out = []
      const probeFns = new Map() // 探针函数名 -> { d, n }，只给下面的兜底用
      let mutators = 0
      let probeSkipped = 0
      for (let i = 0; i < code.length; i++) {
        MUTATOR.lastIndex = 0
        let m
        while ((m = MUTATOR.exec(code[i])) !== null) {
          mutators++
          const api = m[1]
          const d = enclosing(i + 1)
          // 上下文用【原文】（含行尾注释），一眼能看出这是调用还是别的什么。
          const ctx = (rawLines[i] || '').trim().slice(0, 120)

          if (d === null) {
            out.push({
              line: i + 1,
              text: `${api}  不在任何 function 里（顶层代码），没有函数体可查守卫  │ ${ctx}`,
            })
            continue
          }
          if (PROBE.test(d.name)) {
            probeSkipped++
            const rec = probeFns.get(d.name) || { d, n: 0 }
            rec.n++
            probeFns.set(d.name, rec)
            continue
          }
          if (hasGuard(d)) continue
          out.push({
            line: i + 1,
            text:
              `${api}  在 ${d.name} 里（函数行 ${d.at}-${d.end}），` +
              `本函数内没有 AI_IsMultiplayer / AI_ProbesAllowed  │ ${ctx}`,
          })
        }
      }

      // ---- 4) 探针豁免的兜底（见上面「v21 的真正教训」）-----------------
      for (const { d, n } of probeFns.values()) {
        if (hasGuard(d)) continue
        out.push({
          line: d.at,
          text:
            `${d.name}  靠 AI_Probe*/AI_Setup* 前缀豁免了逐条检查（本函数有 ${n} 处目标调用），` +
            '但本函数内没有 AI_ProbesAllowed / AI_IsMultiplayer 总开关 —— v21 漏进多人局的正是这条路径',
        })
      }

      out.sort((a, b) => a.line - b.line)
      if (out.length > 0) {
        // 收尾提示（挂最后一条；19 = main() 的缩进列宽）。要如实说清哪些没查，
        // 否则下次看到命中数会误以为整份文件都扫过了。
        out[out.length - 1].text +=
          '\n' +
          ' '.repeat(19) +
          `⟵ 全文扫到 ${mutators} 处目标调用：${probeSkipped} 处在 AI_Probe*/AI_Setup* 内按设计豁免，其余在上面的命中里`
      }
      return out
    },
  },
}

// ---------------------------------------------------------------------------

function main(argv) {
  const args = argv.slice(2)
  if (args.length === 0) {
    console.error('usage: node tools/lint-scar.mjs <file.scar> [--only L001,L003] [--json]')
    process.exit(2)
  }
  const path = args[0]
  if (!fs.existsSync(path)) {
    console.error('no such file: ' + path)
    process.exit(2)
  }
  let only = null
  let asJson = false
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--only' && args[i + 1]) {
      only = args[i + 1].split(',').map((s) => s.trim().toUpperCase())
      i++
    } else if (args[i] === '--json') {
      asJson = true
    }
  }

  const text = fs.readFileSync(path, 'utf8')
  const results = {}
  let highCount = 0
  let total = 0

  const rawLines = text.split(/\r?\n/)
  for (const [id, rule] of Object.entries(RULES)) {
    if (only && !only.includes(id)) continue
    // ack 过滤：被显式标记为「已知且有意保留」的行不计入结果。
    // 规则编号必须出现在标记里，所以旧标记不会放过新出现的同类问题。
    const found = rule.find(text)
    const hits = found.filter((h) => !ackedLine(rawLines, h.line, id))
    const acked = found.length - hits.length
    results[id] = { severity: rule.severity, title: rule.title, hits, acked }
    total += hits.length
    if (rule.severity === 'high' && hits.length > 0) highCount += hits.length
  }

  if (asJson) {
    console.log(JSON.stringify({ file: path, results, total, highCount }, null, 2))
  } else {
    console.log(`lint-scar: ${path}`)
    console.log('')
    for (const [id, r] of Object.entries(results)) {
      const mark = r.hits.length === 0 ? 'ok  ' : r.severity === 'high' ? 'FAIL' : 'warn'
      const ackNote = r.acked ? `  [${r.acked} acked]` : ''
      console.log(`  [${mark}] ${id}  ${r.title}  (${r.hits.length})${ackNote}`)
      for (const h of r.hits.slice(0, 10)) {
        console.log(`           ${String(h.line).padStart(6)}  ${h.text}`)
      }
      if (r.hits.length > 10) console.log(`           ... 另有 ${r.hits.length - 10} 处`)
    }
    console.log('')
    console.log(`  合计 ${total} 处，其中高严重度 ${highCount} 处`)
  }

  process.exit(highCount > 0 ? 1 : 0)
}

main(process.argv)
