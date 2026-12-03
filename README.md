# 大肥鱼指挥官

![大肥鱼](plugin/docs/cover.png)

**把《帝国时代 IV》的内置 AI 交给 DeepSeek 指挥。**

游戏里装一个大肥鱼模组，DSH 里装一个插件，AI 就不再是那个只会按固定套路出兵的对手 ——
它会读你的战况、按参谋团的判断调整经济和军事，陪你打一整局。

- 大脑在 **DSH**（DeepSeek Harness），决策在 **插件**，执行仍然交给**游戏自己的 AI** ——
  不碰内存、不用引擎后门，全部走引擎公开 API 与文件。
- 参谋团分席：**作战参谋**盯部队打向哪里、**发展参谋**盯采集配比、**督察**只读并报异常、
  **阵营指挥官**是唯一有写权限的人。
- 支持**多 AI 同时接管**（自己打自己也行）。

---

> ## ⚠️ 两个必装前提
>
> **① 游戏启动项要加 `-dev`**
> Steam 库 → 右键《帝国时代 IV》→ 属性 → 通用 → 启动选项 → 填 `-dev`。多人时双方都要加。
> 游戏只在开发者模式下执行模组脚本，不加 `-dev` 时模组一行都不会跑 ——
> 而症状很迷惑人（模式能选、AI 也在打，就是不写状态文件）。这道门槛顺便挡住了想拿模组作弊的人。
>
> **② DSH 的委派深度要改成 2**
> 出厂默认是 1，那样参谋（孙代理）根本建不出来，编制会塌成两层。
> 插件**不会**去改你的 profile，请自己加：
>
> ```yaml
> # ~/.dsh/profiles/<你的 profile>/cordis.patch.yml 末尾
> - id: subagent
>   config:
>     maxDepth: 2
>     maxActiveSubagents: 16
> ```

---

## 📌 版本状态（2026-12-03）

模组分成**多人版**与**单人版**两条线，**插件是两版共用的一份**，靠 `state.txt` 的 `sync=` 自动分流 ——
你不需要选版本，插件自己认。

| | 状态 | 能用的动词 |
|---|---|---|
| **多人版** | **已封包**（不再改动） | `pose` + `gather` |
| **单人版** | **开发中** | `pose` + `gather` + `build` + `ability` + `target` |

**为什么多人版只有两个动词**：另外三个是「只有托管该 AI 的机器能执行」的本地引擎写操作
（`PushScoreMultiplier` / `SetAbilityPriorityOverride` / `Encounter_*`），锁步要求两端模拟一致，
一旦它们真的改变了单位行为，立刻分叉。**这是实测出来的边界，不是保守。**

---

## 快速开始

```
① 装游戏模组 —— 创意工坊订阅「大肥鱼指挥官」，或在模组管理器里加载本仓库的 sga
② 装 DSH 插件 —— 把 plugin/ 整个目录放进 profile（或按「本地插件」方式指向它）
③ 装技能文档 —— 把 plugin/skill/ 复制到 ~/.dsh/skills/feiyu-commander/（可选，但强烈建议）
④ 加上面那两个前提，然后开一局：游戏模式选「大肥鱼」，把要指挥的 AI 栏位设为「接管」
```

**详细的安装步骤、目录确认、故障排查都在 [plugin/README.md](plugin/README.md)。**

---

## 仓库结构

```
mod/aiassistant.scar            多人版模组源码（已封包）
plugin/index.js                 DSH 插件（7 个工具）
plugin/client.js                设置界面
plugin/skill/SKILL.md           技能手册（给 AI 读的作业指导）
plugin/knowledge/engine.json    引擎事实库（217 条，都是踩过的坑）
plugin/knowledge/*.txt|json     能力短名表 / 战法种子
plugin/tools/                   部署 / 采集 / 对比 / 脱敏检查
tools/lint-scar.mjs             静态检查（L001~L008）
tools/lua-check.mjs             真 Lua parser
docs/                           分叉总纲、掉同步完整现场、各轮交接记录
```

---

## 给开发者：三条铁律

**如果你是来改多人版的，违反任何一条，这局就会掉。**

### 铁律一：只改引擎**会复制**的东西

```
✅ AIPlayer_SetStrategicBaseIntention        姿态      —— 引擎复制
✅ AIPlayer_SetGathererDistributionOverride  采集比    —— 引擎复制
✅ Encounter_Create / AddSquad / Start       军事任务  —— 不复制，多人禁用
❌ AIPlayer_PushScoreMultiplier              建造权重  —— 只有托管机能调
❌ AIPlayer_SetAbilityPriorityOverride       能力开关  —— 同上
❌ 任何 AI_Probe*                            会顺带改 AI 状态
```

**判据是实测出来的**：2026-12-01 23:09~23:14 连改 4 次姿态 + 3 次配比，tick 一直同步；
同一局 `build` 一上就掉。

**一句话判据**：凡是「只有托管该 AI 的机器能生效」的调用 —— 单人无害，多人必掉。

### 铁律二：所有意图必须带确定性锚点

```
apply_at_tick = 权威机的 AI_SimTick() + LEAD(24)
两端 AI_SimTick() < applyAtTick 就等
```

**推论：任何新增的意图字段都必须随载荷过线，不许出现「只在本机生效」的分支。**

### 铁律三：client 永不读本地文件

```
多人局里只有广播权威机能读 strategy_pN.txt；其余机器只 mirror 网络意图
```

**两端 mod 版本不一致是致命的**（解码错位）—— 所以两个版本的版本号**绝不能撞**。

---

## 构建与部署

```
构建      game dir = <game-dir>
          EssenceEditor 必须以游戏目录为 cwd，否则 Renderer 步骤会死
          完整命令见 plugin/skill/SKILL.md

静态检查  node tools/lint-scar.mjs mod/aiassistant.scar
          node tools/lua-check.mjs mod/aiassistant.scar 5.1

脱敏      node plugin/tools/redact-check.mjs        （发任何东西之前都先跑）

部署      见 plugin/tools/deploy.mjs
```

**⚠️ 两台机器的 `test1.sga` MD5 必须完全一致，否则载荷解码错位。
症状和「修错了」完全一样 —— 这是整个项目最贵的一课。**

---

## 和单人版的关系

```
共享（思维）              独享（代码）
────────────────────────────────────────
docs/ 全部                 mod/aiassistant.scar
战法库条目                  plugin/index.js
引擎事实（engine.json）      tools/lint-scar.mjs
```

**单人版会把 `build` 做成战术层、把 979 个 `ability` 用起来、探针全开。
那些能力永远不进多人版** —— 不是不需要，是它们会让这局掉。

**反过来，这个库里的每条同步修复，单人版可以照抄（对单人局也无害）。**

---

## 一条给所有人的提醒

这个项目最贵的几次错误，**都不是「没想到」，而是「把推断当实测」**。

```
❌ MI APPLIED 成功            ≠ 生效
❌ ok:true / gatherOk         ≠ 生效
❌ TGT 行出现                 ≠ 部队会动
❌ 「注册成功」               ≠ 「有实现」
❌ 字段是字符串               ≠ 未解析（start="Main" 是阶段名）
❌ 日志里没有                 ≠ 没发生（被 tick % k 门控了）
❌ 时间线吻合                 ≠ 因果（必须做 A/B）
```

**只认：部队实际位移 / 资源与人口曲线 / 两台 CRC 同帧一致 / A/B 对照。**

---

## 许可

MIT。见 [plugin/LICENSE](plugin/LICENSE)。

---

## 免责声明（务必读完）

本仓库中的**全部内容** —— 包括但不限于：

- 引擎知识库（`plugin/knowledge/engine.json`、`ability_pbg_names.txt`、`strategy-seed.json`）
- 技能文档与内部交接记录（`plugin/skill/`、`docs/`）
- 模组源码（`mod/`）、插件源码（`plugin/`）、工具脚本（`tools/`）

**均为个人在实际对局中自行收集、整理、总结而成。** 它们不是官方资料，
没有经过任何形式的独立验证、同行评审或权威审核。

因此：

- 这些数据**可能不完整、不准确、已经过时**，或者与你的游戏版本、文明、
  地图、难度并不对应。
- 使用前请**自行核实**。尤其是涉及游戏机制、引擎 API 行为、数值与
  对局结论的部分 —— 它们大多来自**一次或几次**实测，样本量很小。
- 作者**不对**任何人因使用本仓库内容而造成的任何损失或后果负责 ——
  包括但不限于：对局失败、档位异常、游戏崩溃、存档损坏、联机不同步、
  账号处罚或任何形式的数据丢失。
- **一切风险与责任，由使用者自行承担。** 如果你不接受这一点，
  请不要使用本仓库的任何内容。

本仓库内容按**「现状」（AS IS）**提供，不附带任何明示或暗示的担保，
包括但不限于**适销性、特定用途适用性与不侵权**的担保。

> 游戏内模组与插件属于**非官方的第三方工具**，与《帝国时代 IV》的开发商与
> 发行商无任何隶属或背书关系。使用它们可能在某些平台的条款下存在风险，
> 是否使用请自行判断并承担后果。
