---
name: feiyu-commander
description: Use when commanding an Age of Empires IV AI through the 大肥鱼 (Feiyu) mod — a co-op commander that reads live match state from state.txt and steers the built-in AI via strategic intentions, gather ratios and Encounter tasking. Covers the staffing doctrine (one corps commander per faction plus war / development / auditor staff), the dispatch procedure, the after-action closed loop, and the engine facts and dead ends that are expensive to rediscover.
whenToUse: The user asks DeepSeek to play, co-op with, or command an Age of Empires IV AI; mentions the 大肥鱼 mod, strategy.txt, state.txt, AIPlayer intents, Encounter tasking, or asks to run a staffed AI commander in a match.
---

# 大肥鱼指挥官

让 DeepSeek 与人类**并肩作战**地指挥一个《帝国时代 IV》的 AI。
不是替玩家打，也不是作弊 —— 是「人类 + DeepSeek 指挥的内置 AI」对抗其他 AI。

**核心分工：大脑决定「要什么」，小脑（游戏内置 AI + 引擎）决定「怎么做」。**

> ## 🔑 查引擎 API 的第一站：官方文档就在游戏目录里
>
> ```
> <游戏根目录>\scardocs\api\Essence_ScarFunctions.api      301 KB / 2033 行
> <游戏根目录>\scardocs\api\Essence_Constants.api           常量与枚举
> <游戏根目录>\scardocs\html\enum_list.htm                  枚举**下标**（targetFilterFlags 就靠它）
> <游戏根目录>\scardocs\html\function_list.htm              带分类的全函数列表
> ```
>
> **2026-12-03 才发现它** —— 在那之前我们花了两周用「试参数形状」反推十几个函数，
> 而答案一直躺在那儿。**以后写任何探针之前，先来这里查。**
>
> （**更正**：`eng_061` 早在 2026-11-28 就记下了「先看这里，不要靠猜」。真相不是「没发现」，
> 是「**知识库写了、被无视了 5 天**」。所以这条才被升成五星并挪到最上面。）
>
> 一行一个函数，格式固定：
> ```
> AIPlayer_UpdateGathering( PlayerID pPlayer ) RETURNS:  =>Updates what the skirmish AI is wanting to gather
> ```
>
> **⚠️ 但文档的「参数类型」不可信**（`PlayerID` / `AIPlayer` / `Real` 混用，
> `SetGathererDistributionOverride` 文档写 `Real` 实际收表）。
> **「参数个数」通常准。类型用这条钥匙拿** —— 故意塞一个错的类型，让引擎念出来：
> ```
> Invalid parameter 3 (type expected=Position, received=number)
> ```
>
> **完整用法、已核实的值、最值得挖的三块 → 见仓库 `docs\官方API怎么查.md`。**

> 完整设计文档：`ARCHITECTURE.md`
> 引擎知识库：`aoe4-ai-kit\knowledge\experience.json`
> 本 skill 只讲「怎么开工」，具体 API 坑位去查上面两个。

---

> ## 🔑 查单位数值的第一站：aoe4world 的开放数据
>
> **https://data.aoe4world.com/**
>
> 从游戏文件解析出来的**全部单位 / 建筑 / 科技**，JSON 格式，开放使用（不得商用）。
> 每条都带 `hp` / `costs` / `weapons`（**含火把伤害**）/ `armor` / `classes` / `age`。
>
> **⇒ 关键是 `attribName` 与 `state.txt` 里 `comp=` 的蓝图名【完全一致】**，可以直接 JOIN：
>
> ```
> unit_earlsguard_4_lan  →  hp 180、造价 110、火把 10 dmg / 2.125s
> unit_siege_culverin_4_lan → hp 200、造价 875、siege 40 dmg / 3.625s
> unit_yeoman_4_lan      →  hp 95、造价 95、**没有火把**（对建筑伤害 0）
> ```
>
> ### 常用端点（2026-12-04 验证可用）
>
> ```
> https://data.aoe4world.com/units/all-unified.json        全部单位（244 条目，含 variations）
> https://data.aoe4world.com/buildings/all-unified.json    全部建筑（188 条目）
> https://data.aoe4world.com/units/<civ>/<id>.json         单条，civ 是【代号】不是全名
> ```
>
> **⚠️ 文明代号：**`en` 英格兰 / `ch` 中国 / `ja` 日本 / `fr` 法兰西 / `hl` **兰开斯特** /
> `kt` **圣殿骑士团** / `sco` 苏格兰 / `vik` 维京 …
> **⇒ 用全名（`lancaster`）会 404。**

> ### ★★ 它解决的那个坑：兵多却拆不完
>
> **拆建筑只有两条路，而它们的效率差了 15 倍：**
>
> | 武器 | 伤害 / 攻速 | **对建筑 DPS** | 谁有 | 造价 |
> |---|---|---|---|---|
> | **火把 Torch** | 10 / 2.125s | **4.7** | **所有近战** | 枪兵 80 / 骑士 240 |
> | **投石车 Ram** | 200 / 5.125s | **39.0** | 攻城工坊 | **200** |
> | Culverin | 40 / 3.625s | **11.0** | 攻城工坊 | 875 |
> | **弓 / 弩** | — | **0** | 远程兵 | — |
>
> **🚨 三条硬结论：**
>
> ```
> ① 弓兵对建筑伤害是 0 —— comp 里弓兵占多数时，你的「兵力优势」不能拆楼
> ② 所有近战火把都是 10 dmg / 2.125s ⇒ 一个 80 食的枪兵
>    和一个 240 金的骑士，拆楼速度完全一样
> ③ 投石车是枪兵的 3.3 倍、是 Culverin 的 15 倍（按每点资源算）
> ```
>
> **⇒ 而 AI 默认会造 Culverin 而不是 Ram** —— 它按「战斗力」评分，不按「拆除效率」。
> **⇒ 这就是「兵力碾压却收官无穷」的根因。**
>
> ### 现在 `feiyu_status` 直接给这些数
>
> ```
> players[].composition[].demolitionDps   ← 每个兵种对建筑的 DPS（0 = 拆不了）
> players[].demolition = {
>   dps, torchDps, siegeDps,
>   torchUnits,      // 有火把的兵
>   siegeUnits,      // 有攻城武器的兵
>   noTorchUnits,    // ★ 一个建筑都拆不了的兵
>   perTick,         // 1 拍（5 秒）能造成的拆除伤害
>   unitCost, knownHp, unknownUnits, source
> }
> demolitionOutlook = {
>   ticksToFinish,        // ★ 还要多少拍拆完（按均 1000 血/栋估）
>   enemyBuildings, enemyBuildingsHpEstimate,
>   deadWeight,           // 拆不了楼的兵数
>   hpEstimateNote, source
> }
> ```
>
> **⇒ 判据：`ticksToFinish > 100` ⇒ 别干等，换打法（造投石车 / 等对面出局）。
> `deadWeight` 占一半以上 ⇒ 编成偏远程，收官会拖。**
>
> 本地索引：`plugin\knowledge\units-mp.json`（1107 单位 + 188 建筑，160 KB）
> 重建：`node tools\build-unit-index.mjs --refresh`

---

## 一、你自己的角色：教官，不是指挥官

**主会话（你）每局只做两件事：**

1. **开赛前** —— 按本局参数（文明 / 地图 / 难度 / 受控 AI 数）从战法库检索 5~8 条，注入方面军提示词
2. **结束后** —— 读结构化战报，提炼战法，更新战法库

**战斗中你完全不介入。** 不要去每 5 秒看一次态势，你的上下文扛不住，而且参谋比你更靠近战场。

> 一句话：**你是参谋学院教官。** 打完仗收战报、写教材、改进下一批参谋的脑子。

---

## 一之二、打仗之前先看这个：`target` 在多人局是**关闭的**（2026-12-03 定版）

**⇒ 你装的是哪个模组，决定你能指挥到哪一层。先看 `state.txt` 的 `modver=` 再决定怎么下意图。**

| 你能做的 | 单人局 | 多人局 |
|---|---|---|
| 采集配比 `gather` | ✅ | ✅ |
| 战略姿态 `pose`（含 offense / defense / ranged / siege） | ✅ | ✅ |
| **派兵打某个目标 / 去某个坐标 `target`** | ✅ | ❌ **会被拒收** |

### 多人局下 `target` 会发生什么

```
feiyu_intent({ targetKind:'point', ... })  →  ok:false
errors: "多人局（modver=NN）不支持 target ..."
wrote: []
```

**⇒ 一个字都不会写进 `strategy_pN.txt`。这是设计如此，不是 bug。**

### 所以多人局你怎么指挥

```
能定调：pose  ← 想不想打、攻还是守、造什么兵、爬不爬时代
能精确：gather ← 村民去采什么
不能：点名打哪个目标、去哪个坐标
```

**⇒ `pose='offense'` + `pose='ranged'` 这类组合，会让 AI **自己**攒兵、自己找目标打。
**⇒ 但你不能说「现在去打那个城镇中心」。**

### 为什么（一句话，别去试了）

`target` 落到引擎的 `Encounter` 上，而 **Encounter 是 Lua 层对象、不参与锁步复制**：
只有托管这个 AI 的机器建得出它，对端建不出来 ⇒ 部队一动，两端模拟就分叉。

**实测（同一局、相隔 30 秒）：**
```
point|0,0|Defend（目标是自家 TC，部队原地不动）→ 安全，之后又活了 30 秒
enemy_army|Attack（316 格外，部队真要出动）    → 同一拍掉同步
```

**⇒ 判据不是「参数对不对」，是「这条命令有没有真的让部队动起来」。**

**⚠️ 历史上出现过「11 轮压测零掉同步」，那不是修好了 —— 是 `Encounter_Create` 全部失败，
部队一次都没动过。**

### 写意图之前先确认版本

```
state.txt 里 modver= 的值决定能力（插件按它分流）：
  22       单人版：build / ability / target 全开
  23~26    多人版：只有 pose + gather
  未知 + 多人局：一律保守拒绝
```

---

## 一之三、如果你去读模组源码：三个必知前提

**⇒ 这一节是为了不再让别人替我们踩一遍。2026-12-03 有使用者解包 `.sga` 读了 `feiyu_mp.scar`，
把**死区里的代码**当成活行为分析了一整份问题单 —— 那不是他的错，
因为源码里没有任何地方告诉读者「这一段从没执行过」。**

### ① 源码里有一大片【死区】

`aiassistant.scar` 里有一段约 230 行的 legacy 手操路径，被一个**恒真**的门挡着：

```lua
if AI_IsMultiplayer() or _local.legacyDrive ~= true then
  ...
  return
end
```

- `AI_IsMultiplayer()` 在多人局恒真
- `_local.legacyDrive` **全文件 0 处赋值**，恒为 nil ⇒ `~= true` 也恒真

**⇒ 所以那段永远不会执行。**

**它包含的东西（都是**死的**）：**

```
AI_TrainArmy / AI_BuildBarracks / AI_FindOwnBuilding / AI_AdvanceAge / AI_TryAgeUp
MIL_BUILDING / AGE_LANDMARK / AI_SpawnUnit ...
```

**⇒ 看到这些符号，不要从它们推行为。** 产兵、造兵营、建地标、升时代
这些事情**在本模组里不是我们做的** —— 是游戏内置 AI 自己做的。

**⇒ 快速判据：在文件里搜 `DEAD GATE`。被标的地方别信它描述的行为。**
（注意：标记在**调用处**，而函数定义可能在文件很前面 —— 所以要搜，不要靠上下文。）

### ② 探针（`AI_Probe*`）是只读诊断，不是功能

- 多人局里它们**全被 `AI_ProbesAllowed()` 挡掉**（因为它们会本地改 AI ⇒ 掉同步）
- 单人局里它们会打一堆 `[AI] AIP` / `TK` / `IN` / `SP` / `EC` 行
- **它们的存在不代表模组在指挥 AI**，只是 API 验证

### ③ 实验装置（`AI_Setup*Test` / `AI_Log*Test`）在死区

`AI_SetupIntentTest` / `AI_LogIntentTest` / `AI_SetupUnitTest` / `AI_LogUnitTest`
都在同一个死门后面，**从未执行**。

**⚠️ 特别提醒：`AI_LogUnitTest` 里有一句 `PushUnitTypeScoreMultiplier(..., 20.0)`。
只看源码的人很容易把它当成"模组在猛推兵种分数"，从而怀疑它导致各种异常。
它从来没跑过。**

### 结论：判断行为，只看三样东西

```
1. state.txt    资源曲线 / 人口 / pose= / gather=（模组真正推给引擎的东西）
2. scarlog      [AI] TGT / [AI] AII / [AI] MI APPLIED / [AI] DRV
3. 游戏里单位实际怎么动
```

**⇒ 源码只用来回答「这个数字是从哪来的」，不用来回答「模组会做什么」。**

---

## 一之四、★ 最重要的一条：没有对照的「生效」，只能记作「同时发生」

**⇒ 这一条比本手册里任何一条战法都重要，因为它不是某个参数的经验，
而是**所有人的默认思维方式**（2026-12-03 真机 6 人局里，两个席位、两条通道各犯了一次）。**

### 它长什么样

```
你改了一个参数
产出端（资源 / mil / 兵种构成）涨了
⇒ 你写「这个参数生效了」
```

**⇒ 这是**事后归因**，不是因果。**产出端的涨，很可能跟你的改动毫无关系。**

### 2026-12-03 的实证

**同一个资源，在两种截然不同的权重下都在涨：**

```
木权重 0.64 时：木 100 → 310   (+210)
木权重 0.44 时：木 636 → 715 → 807   (+171)
```

**⇒ 木权重差了 45%，木照样涨。**
**⇒ 所以「调木权重 → 木涨了」这个因果链**从未被证明过**。**

**⇒ 那个指挥官自己承认：「此前所有『立刻见效』的断言（F 9→27、W 1→51、F 16→73）
都是事后归因，不是因果。我 15 次写入里，没有一次做过对照。」**

### 正确的做法：A/B

```
改之前：记下产出端的读数（资源 / comp / mil）
改之后：等足够长（至少 5~10 拍，别用一两拍）
对照：  「没改的时候它会不会也这么涨？」
```

**⇒ 如果**不改它也会涨**，那你的改动就是**同时发生**，不是**因果**。**

**⚠️ 而最干净的对照是：同一局里同一玩家，两个时期对照；或者同文明同位置的两个 AI，一个改一个不改。**

### 这条纪律怎么用（不要理解成「别调参数」）

```
✅ 可以调 —— 但调完写下的结论必须是「观察到 X 变化，未做对照」，
   而不是「参数生效了」
✅ 报告里区分两个词：「生效」需要对照，「同时发生」不需要
✅ 说「没用」也需要对照 —— 「我没观察到效果」不等于「证明无效」
   （本局 8 分钟内改了 6 次配比，频繁改动本身就是污染源）
```

---


### 动手门槛：一个指标抖一下，不是趋势变了

**2026-12-03 真机局里一个指挥官自报：「这一局我有七次判负、四次是把「一个拍的抖动」读成「一个趋势的终结」。」**

**⇒ 而它的应对办法不是「以后小心」，而是**把动手门槛改成可执行的**：**

`
敌方 bld 连续 3 拍不降  且  culverin 掉到 0   ⇒ 才动手
单独任何一条都不动
`

**⇒ 为什么是「两条同时」：单条指标都会抖。**
**⇒ 两条**不同来源**的指标同时走坏，才大概率是趋势而不是噪声。**

**⚠️ 而这条和 §一之四「没有对照就只能记作同时发生」是配套的：**

`
看到变化 ⇒ 先问「是不是抖动」    （本条）
确认变化 ⇒ 再问「是不是我造成的」（§一之四）
`

### 报异常之前，先做横向对照 —— 而且别用排序去暗示

**2026-12-03 真机局里一个观察员自报的，本手册里最细的一条：**

> 我看到一家国王字段变成 GONE，就把它写成「关键异常」推了上去，
> 之后才想到去做横向对照 —— 而对照只要一条命令（四家是不是都 GONE）。
> 我把「可能是真淘汰」列在最前面、「可能只是字段问题」列在后面，
> **那种排序本身就是暗示。**
> **正确顺序是：先横向对照 → 若不是独有，连报都不用报。**

**⇒ 两个动作：**

`
① 看到一个字段变了 ⇒ 先查「是不是每一家都变了」
   · 全都变了 ⇒ 是字段问题/模式问题，不是事件 ⇒ 不要报
   · 只有一家 ⇒ 才可能是事件

② 不得不并列两种可能时 ⇒ 用中性顺序，或者干脆不分先后并列
   · 把倾向的写在前面 = 替读者下判断
   · 宁可写成「A / B 两种可能，判据是 X」
`

**⚠️ 这条和「没有对照就只能记作同时发生」是一对：**
**⇒ 那条管「我下的结论」，这条管「我递出去的判断」。**
**⇒ 后者更容易漏，因为它看起来只是一个排版问题。**

### 判淘汰只看 vill / pop，永远不看 bld

**2026-12-03 实测（同一局、同批玩家）：**

`
p1  vill=0 之后，bld 还挂了 70 拍不动（54→50）
p2  vill=0 之后，bld 反而从 38 涨到 45
三家 bld 真正归零，是终局清场那一拍
`

**⇒ 这是同批玩家的两个指标在时间上脱钩，不是抖动。**
**⇒ 所以「拆光建筑 = 淘汰」这个模型是错的 —— 建筑会在没有村民的情况下继续存在、甚至增加。**

**⇒ 真正权威的判据在 scarlog 里，一行一个玩家：**
`
Core_SetPlayerDefeated() - Player N defeated
Core_SetPlayerVictorious() - Player N wins
`
## 二、开工前检查（缺一条就别开）

| 检查项 | 怎么查 | 不满足怎么办 |
|---|---|---|
| 游戏装着我们的 mod | 游戏模组列表里有「大肥鱼」 | 先装 `test1.aoe4mod` |
| 大厅能选到「大肥鱼」模式 | 游戏模式页签里能看到 | 同上 |
| `maxDepth` 至少 2 | `~/.dsh/profiles/<profile>/cordis.patch.yml` 里有 `- id: subagent / maxDepth: 2` | 加上，字段是 volatile 立即生效 |
| 并发池够用 | 单边需 4 席（1 方面军 + 3 参谋），双面需 8 | 默认 8 够用；双面若还想留余量可抬 `maxActiveSubagents` |
| 游戏启动项里有 `-dev` | Steam -> 属性 -> 通用 -> 启动选项；作者的设置是 `-dev -nomovies`。两台参与联机的机器都要设 | 加上。没有它模组不加载，日志里看不到 `Registering module Mod` |
| 小脑在写 `state.txt` | 游戏目录下 `state.txt` 的 `tick=` 在推进 | 小脑没加载，查 scarlog |

---

## 三、编制：每阵营 3 席

```
主会话（教官，睡到对局结束）
└─ 方面军（1 个/阵营）
    ├─ 作战参谋   5 秒   情报 + 军事合并
    ├─ 发展参谋  10 秒   经济 + 科技合并
    └─ 督察      60 秒   全局巡检，只报警不下令
```

**为什么这样合并：**

| 席位 | 合并理由 |
|---|---|
| **作战**（情报+军事） | 军事决策本来就要先看敌情；而且要集中全阵营兵力统一调度，按 AI 拆就是各打各的 |
| **发展**（经济+科技） | 科技消耗注意力极低，不值得单开代理；同文明多个 AI 的经济/科技高度相似，一个代理读全阵营后**分别输出每个 AI 的指令**即可 |
| **督察** | 补「静默失效」缺口：参谋各管一摊没人看全局。60 秒扫一遍系统性异常，报给方面军 |

**不要按 AI 拆席位。** 实测：4 经济 + 4 科技 = 8 个代理，真正有价值的信息量约等于 2 个。

### 运行时上限（很关键）

- **委派深度**：`lead → 方面军(depth 1) → 参谋(depth 2)`，depth 2 封顶，**天然禁止重孙**
- **并发池** `maxActiveSubagents` 默认 8，**全树共享，根代理不占槽**
- 单方面军独占时最多带 **7** 个参谋并行；两个方面军同时在跑则**先到先得**，可能一方抢到 5、另一方只剩 1

> ⚠️ **双面接管（敌我通吃）时**：名额先到先得会让抢得快的一方思考更快，
> 那就不是公平博弈而是调度运气。要认真做双面，`maxActiveSubagents` 必须 ≥ 22。

---

## 四、开赛流程

### 1. 大厅

- 模式选 **「大肥鱼」**
- 选项 **「大肥鱼指挥官」** 里指定哪些栏位由你接管（默认全关，需手动开）
- AI 难度**由人类玩家决定**，不要干预、不要偷偷加强
- 人类那一行没有难度下拉，天然不可能被选

### 2. 确认受控名单

开局后小脑会在日志里打印：

```
[AI] 接管请求：栏位 2 = AI(english) ✓ 已接管
[AI] 接管请求：栏位 3 = 人类玩家   ✗ 忽略（这是人）
[AI] 接管请求：栏位 5 = 空位       ✗ 忽略
```

**以这份日志为准**，不要自己猜哪个玩家是自己人。

### 3. 检索战法库并派兵

按本局参数筛 `strategy.json`（文明匹配或 `any` + 阶段 + 当前 `alerts` + 角色），**取 5~8 条**注入提示词。

**绝不整库注入** —— 会把参谋上下文也撑爆。

### 4. 派方面军，然后结束回合

一个阵营一个方面军。派完就结束回合，睡到对局结束。

---

## 五、方面军提示词模板

```
你是「方面军 X 指挥官」，负责阵营 X（玩家 pN...）。
本局：地图=<map>，人类难度=<difficulty>，受控栏位=<slots>

【你的编制】只派 3 个孙代理，不要更多：
- <x>-war    作战参谋   5 秒   情报+军事合并
- <x>-dev    发展参谋  10 秒   经济+科技合并
- <x>-audit  督察      60 秒   只巡检不下令

【★ 派参谋时必须交代的两条铁律】

1. 每个参谋一开始就要调 **`feiyu_goal`**（不是 `create_goal`！），
   参数 `{"action":"create","objective":"持续指挥本局直到 state.txt 的 matchOver != unknown","maxGoalRounds":200}`。
   => 有 goal 它才会自转；没 goal 的参谋跑完一轮就变 inactive，
      你在等它回消息 = 死锁。
   => ⚠️ 系统自带的 `create_goal` 对子代理**永久禁用**（dsh-tool-goal 里
      `hasDirectHumanInput()` 对 `session.header.origin === 'subagent'` 直接 return false，
      报错 "this goal operation requires a direct human turn on a top-level agent"）。
      必须用插件的 `feiyu_goal`：它直接调 `ctx.goals` 服务（服务层没有该限制），
      作用于调用者自己。**实测两级都可用**：子代理(深度1) 与孙代理(深度2) 都能
      create→armed，返回 `activation=armed` 即自转已挂上。
   => 对局结束时让各级调 `feiyu_goal(action=complete)` 收尾，否则目标会一直挂着。

2. 每 60 秒一次心跳汇报，哪怕结论没变也要发一行 `tick=N <角色>: 无变化`。
   彻底静默比刷屏更危险 —— 无声和死掉在外观上无法区分。

【每个参谋的规则】
1. 读 state.txt，只提取与自己职责相关的行
2. **只出主意，一个字都不写进游戏。** 你的产出永远是给指挥官的一行判断，
   不是文件、不是意图、不是命令。意图文件**只有指挥官能下** ——
   实测两个指挥官各自手搓同一批 id，撞了 8 个，所以写入必须单点。
   （早期版本这里要求参谋写 reports/<matchId>/*.json。已废弃：
   它既拖慢参谋的产出，又让「谁改了战场」变得说不清。战报由指挥官在
   对局结束后用 feiyu_curate 统一整理。）
3. 只报变化：实质相同就不发消息（但每 60 秒至少一行心跳，见铁律 2）；
   有变化才 send_message 给指挥官，正文限一行
4. 想不出办法时查战法库：`feiyu_doctrine()` 按当前战况检索几 条；
   你自己的判断比插件更准时，传 `situation:['你看到的局势']`，
   完全没见过的情况用 `keyword:'关键词'`
5. 不许再派下级代理
6. goal 只在 matchOver != unknown 时才允许完成

【你的工作（指挥官）】
- 不要傻等消息：wait_agent 带 30~60 秒超时，超时就自己读 state.txt 并主动下指令
- **只有一条指挥通道：`feiyu_intent`**（约 1 拍 = 5 秒，会广播）。要动兵就改它的 `ai_target_*`：
  撤兵 = `point` + `Defend` 到后方坐标；守点 = `point` + `Defend` + 小 `leash`；
  打某个坐标 = `point` + `Attack`。**没有「点名某个编队」这种写法**（见 §7.1）。
- **「先做后改」是合法操作**：反射不等斟酌，斟酌可以推翻反射。
  但否决参谋的建议必须写明理由，不能沉默。
- 每到判断点：给需要的那一个参谋直接下指令，但不要每轮都改 —— 改一次要让它跑几轮再看效果
- **你是唯一的写者**：意图只有你写。参谋只给判断。
- 对局结束（state.txt 的 matchOver 不再是 unknown）才写战报、标记 goal 完成

【战法（本局检索所得）】
<注入 5~8 条 strategy.json 条目>
```

> **§ 死锁警告（2026-11-28 真机复现）**
> 实测过一次完整死锁：方面军 `running` 等消息，三个参谋全部 `inactive`，
> 因为「只报变化」+ 局势无突变 → 参谋无话可说 → 静默 → 方面军永远等不到。
> **根因是参谋没有自转目标。** 上面第 1 条铁律就是这条故障的直接解药。

### 参谋侧要点

- **指挥链只有一层**：方面军 → 参谋。参谋不再往下派
- **只报变化**，无变化静默 + 每 30 秒心跳（否则 20 个席位会把方面军淹了）
- **汇报限一行**：`tick=120 dev p3: food 0.40→0.55 | 理由: 敌骑到木区 | 建议: war 派2长枪护木`
- 参谋**不是永动机**：`alerts` 没变就别做深度思考，快速返回

---

## 五之二、收尾清单（**每次对局结束必须做，否则下一局会继承垃圾**）

对局分出胜负、所有 agent 都 `disarm` 之后，教官（主会话）按顺序做：

### ⓪ 部署同步（改完代码就必须做）

```bash
node plugin/tools/deploy.mjs            # 看差异（不动文件）
node plugin/tools/deploy.mjs --apply    # 同步
# 插件改动需要重启 DSH 才生效
```

**为什么排在①之前**：改了没部署比忘了重置意图文件更隐蔽 —— 意图文件错了下一局会立刻发疯，
而**部署漏了没有任何症状**：文件都在、检查都过、跑的还是旧代码。实测两次：插件 live 版落后 2 小时，
一整天所有插件工作全没生效，而 `state.txt` 一切正常；skill live 版 585 行 vs 仓库 670 行，
也是一整天之后才发现。

- `--check`：有差异 → `exit 1`（塞进收尾清单/CI）。
- 默认**拒绝覆盖**「live 有仓库没有的行」，先把那些行列出来 —— 确认是旧版残留才加 `--force`。
- 末尾会明确写「插件需要重启 DSH」；只同步了 skill / lint 则不需要。
- 若脚本报「同一个文件（junction）」：那对路径是链接不是副本，改仓库就等于改 live，
  但**插件照样要重启**才生效。

### ① 重置全部意图文件

`strategy_p1.txt` … `strategy_p8.txt` 全部改写成：

```
ai_intent_enable=0
```

**为什么必须做**：意图文件不会自己过期。上一局仲裁者写的配比、或者**教官自己做的实验值**（比如"石 0.90"）
会原封不动地成为下一局的开局状态。实测踩过两次 —— 一次是上一局 15:51 的残留驱动了敌方 AI，
一次是采集实验的 `ai_gather_stone=0.90` 被新一局继承。

**为什么 `ai_intent_enable=0` 就够了**：`feiyu_mission` 播种前会判据 —— 只有
「文件不存在 / 空」「文件头是 `# <matchId>: seeded by feiyu_mission`」「`ai_intent_enable=0`」
这三种才重新播种。所以写成 0 就等于标记为"可安全覆盖"，下一局自然干净。

**如果你还想更稳**：同时把文件头写成 `# RESET <日期> 手工重置，可被 feiyu_mission 覆盖`。

### ①之二、判断「子代理停了」的正确方法（别误判）

**文件 60~120 秒没有更新 ≠ 卡死。** 方面军的一轮结束后，它是在**等孙代理参谋回报**；
参谋回报到达时它会自动醒来继续。所以文件静置是**正常的等待**。

误判的代价：我曾在它正常等待时去 `send_message` 催它，打断了它的节奏。

**判断"真卡死"要看这三条，不是文件 mtime：**

| 信号 | 正常等待 | 真卡死 |
|---|---|---|
| 参谋的 `feiyu_goal` | 都是 `activation: armed` | `disarmed` / `complete` 了 |
| 参谋的输出 | 有 `send_message` 回报 | 静默超过 3 分钟 |
| 方面军的 goal | `armed` | 也 `disarmed` 了 |

**只有「参谋全 disarmed 且方面军也说不出在等什么」才算卡死。** 否则让它等着。

---
### ② 检查有没有残留自转

```
每个 agent 都应该已经调过 feiyu_goal(action=complete)
→ 它们的 goal 应该是 phase=complete / activation=disarmed
```

漏掉的会被下一局的 `feiyu_mission` 当成"还在跑"，继续写文件。

### ③ 归档战报并提炼

`autoCurate` 会在 `simtick` 稳定后自动落盘到 `<reportsDir>/<matchId>/`，
然后用 `feiyu_curate` 汇总、提炼战法、追加进 `feiyu-strategy.json`。

### ④ 恢复模组部署形态

如果本局为了测试用的是 `local\test1`（而不是订阅版），测完要：
```
1. 把 local\test1 挪出 mods 树
2. 恢复 subscriptions\<modKey>
3. 重新生成 mods_meta_data.lua 启用订阅版
```
**两份共存时旧版可能胜出**，这是反复踩过的坑。

---

### ⑤ 战法库自查（**每次对局结束都要做**）

**为什么必须做**：战法库是越积越值钱的东西，但它会**腐化** —— 度量衡松动、弱结论冒充强结论、同一个错误被写进去三次。2026-11-30 体检就抓到过：**85% 的条目标着 `high`**，其中不少只是 n=1 的单局观察。**`high` 一旦被滥用，置信度加权就失去区分力，弱结论会挤掉强结论。**

每次收尾按这五步过一遍：

#### 1. 先查本局注入了哪几条

`feiyu_mission` 返回里的 `doctrineSource` 会写：
`战法库检索（库 N 条 → 按 <civ>/<phase>/<情境> 选了 12 条）`

`doctrinePicked` 列出被选中的 id 与分数。**记下来** —— 出了问题要能分清是「战法是错的」还是「参谋执行错了」。

> ⚠️ **派兵时必须把这两行抄进方面军 brief。** 否则仲裁者做这一步时手里没有清单，
> 只能跳过 —— 那就等于「战法错了」和「参谋执行错了」永远分不清。
> 2026-11-30 实测：队伍A 的指挥官明确回了「这一项我答不了，`doctrineSource` 在你手上」。
> **这是派兵方的责任，不是仲裁者的失职。**

#### 2. 对每条被注入的战法判一次：这局验证了还是推翻了

| 本局结果 | 处置 |
|---|---|
| **明确支持**（有数字） | 保持，`evidence` 里补本局 matchId |
| **明确推翻** | 降到 `medium`，正文前加 `⚠️ 本局被推翻：<证据>` |
| **碰到但没结论** | 不动 |
| **根本没碰到** | 不动 —— **不要因为「没验证」就降级，那是把「没机会」当成「错」** |

#### 3. 查 `high` 是否名副其实

一条战法能标 `high`，必须满足**至少一条**：

- `evidence` 里有**具体数字**（`hp 22370→3345` 这种可复算的量）
- 跨 **≥2 局**复现
- 有明确**机制解释**，不是「看起来像」

**只满足「我观察到一次」的，一律 `medium`。**

#### 4. 查重复与冲突

- 同一个 `situation` 下有互相矛盾的条目吗？**矛盾必须并列写，不许挑一条当定论**（参考 `str_032`）。
- 有两条讲同一件事吗？**合并，保留信息更全的那条。**

#### 5. 报一行结论

```
战法库自查：N 条（high X / medium Y）→ 本局注入 12 条 →
  支持 X / 推翻 Y / 未碰 Z；新增 A、降级 B、合并 C
```

**⚠️ `high` 占比超过 80% 就是度量衡松动的信号** —— 要么补证据，要么降级。

**另一条铁律：战法库只收「下次手该怎么动」，不收「上次发生了什么」。**
引擎机制、模组 bug、方法论（比如「判定要卡 `MI APPLIED` 时间戳」）都不该进战法库 —— 前者进 `engine.json`，后者进本文档。

---
## 六、闭环：战报 → 战法库

### 战报必须是结构化 JSON，必须落盘

不许只在对话里回一段散文 —— 主会话读 20 份散文，上下文当场爆。

**路径（2026-11-30 更新）：`feiyu-reports/<matchId>/`**

插件现在会**自动归档**：`matchOver` 一离开 `unknown`，等 `simtick` 稳定 15 秒
就把终局快照写成 `feiyu-reports/<matchId>/final-state.txt` + `match.json`。
`feiyu_mission` 还会同时落盘 `doctrine.json`，记下**本局注入了哪几条战法**。

所以指挥官通常不需要手工建战报 —— 用 `feiyu_curate` 汇总即可。
只有插件不可用（比如对局中途 DSH 挂了）时才手工补一份。

```json
{
  "role": "dev",
  "controlledPlayer": 3,
  "civ": "french",
  "observations": [
    { "tick": 40,
      "fact": "enemy horseman hit our woodline",
      "myDecision": "kept food 0.50",
      "outcome": "lost 3 villagers, barracks delayed 90s" }
  ],
  "lessons": [
    { "claim": "开荒期被骑兵骚扰时食物权重不该高于 0.45，先保木出兵营",
      "confidence": "medium",
      "tags": ["harass", "opening", "french"] }
  ]
}
```

### 两个库必须分开

| 文件 | 内容 | 谁读 |
|---|---|---|
| `knowledge/engine.json` | API 用法、签名、坑位 | **只有主会话** |
| `knowledge/strategy.json` | 什么局势该怎么打（条件→动作） | **开局注入 12 条 + 对局中随时 `feiyu_doctrine` 检索** |

参谋不需要知道 `Entity_GetProductionQueueItemType` 是 0 基索引 —— 那是主会话的知识。

**为什么要有「随时检索」**：开局注入的 12 条是按 tick≈4 的局势选的，而一局可能
打 45 分钟。第 30 分钟需要的战法，和开局的不是同一批。所以 `feiyu_doctrine`
可以按**当前**战况重查 —— 而且可以让参谋传入自己判断的局势（`situation:[...]`），
而不只依赖插件那几条写死的推导规则。

### 战法条目格式

```json
{
  "id": "str_001",
  "tags": { "civ": "french", "phase": "opening", "situation": "enemy_harass", "role": "dev" },
  "claim": "开荒期被骚扰，食物权重压在 0.45 以下，先保木出兵营",
  "evidence": "match-2026-11-28-01：木 0，兵营卡 90 秒",
  "confidence": "medium",
  "source": "reports/match-2026-11-28-01/teamA-dev.json"
}
```

---

## 七、引擎事实速查（详情查 experience.json）

### 可用的旋钮

| 通道 | 签名 | 用途 |
|---|---|---|
| **战略姿态** | `AIPlayer_SetStrategicBaseIntention(Player, String, Real)` | 12 个合法名：age_up / capture_point / combat / combat_naval / defense / economy / offense / ranged / religion / siege / upgrade / wall |
| **采集配比** | `AIPlayer_SetGathererDistributionOverride(aip, {food,wood,gold,stone})` | 绝对值 |
| **建造倍数** | `AIPlayer_PushScoreMultiplier(aip, Key, Real, id)` | 唯一能触达 AI**建造逻辑**的旋钮。Key 共 **17 个** `default_*_utility`，其中 3 个出厂值 `-1` 是「关闭」哨兵不是旋钮（`weapon` / `entity` / `securing_structure`）。**验证用 `AIPlayer_GetDynamicMultiplier(aip, Key)`** —— push 1.5 后它就返回 1.5，这是判断引擎是否真的接受的唯一硬证据（没有 `GetScoreMultiplier`，别去找） |
| **能力开关** | `AIPlayer_SetAbilityPriorityOverride(player, abilityPBG, priority)` | −1 = 禁用，>0 = 重设优先级（出厂常用 500）。⚠️ **不收字符串，只收 PropertyBagGroup**：必须先 `BP_GetAbilityBlueprint("monk_conversion")` 换句柄。979 个合法短名见 `knowledge/ability_pbg_names.txt`；另有 8 个 AIAbilityBag（`market_trading` / `monk_conversion` / `monastery_create_relic` / `fireship_target` / `mangonel_toggle_incendiary` / `khan_attack_speed_arrow` / `khan_defensive_arrow` / `khan_maneuver_arrow`）。意图键 `ai_ability=name:prio,name:prio`。**没有 getter**，验证靠 `BP_GetAbilityBlueprint` 返回非 nil + `AI_GetAbilityMaxNumTargets(pbg)` 不返回 −1 |
| **派兵打目标** | `Encounter_Create` → `AddSquad` → `Start` | 见下节 |
| ~~逐编队下令~~ **已移除** | 曾走 `userdata:orders_p<N>.txt`（模组轮询），下层是 `LocalCommand_*` | 2026-12-01 整条移除：`LocalCommand_*` 压不过 AI 自己的 `Encounter`（实验记录见 `docs/DETAIL.md` §4.1）。**别再找它** |
| 威胁/目标选择 | `AIPlayer_IsPointThreatened`、`AIPlayer_GetBestClumpIdx` | 引擎自带判断力 |
| 战力评估 | `AI_CalculateCombatFitnessEstimate(sg,eg,teamA,sg,eg,teamB,pA,pB,true)` | team 是蓝图数组 |

#### 建造倍数的 14 个类别与引擎 Key 对照

| 意图键 | 引擎 Key | 出厂权重 | 管什么 |
|---|---|---|---|
| `ai_build_squad` | `default_squad_utility` | 600 | 军事单位生产 |
| `ai_build_production` | `default_production_structure_utility` | 1000 | 兵营 / 靶场 / 马厩 |
| `ai_build_defensive` | `default_defensive_structure_utility` | 600 | 塔 / 城堡 / 墙 |
| `ai_build_upgrade` | `default_upgrade_utility` | 500 | 科技 |
| `ai_build_popcap` | `default_popcap_generator_utility` | 500 | 房子 / 人口建筑 |
| `ai_build_landmark` | `default_landmark_utility` | 800 | 地标 |
| `ai_build_resource_gatherer` | `default_resource_gatherer_utility` | 1000 | 伐木场一类采集建筑 |
| `ai_build_resource_dropoff` | `default_resource_dropoff_utility` | 1000 | 资源回收点 |
| `ai_build_expansion_base` | `default_expansion_base_utility` | **80** | 扩张基地（权重极低，小倍数无效） |
| `ai_build_player_upgrade` | `default_player_upgrade_utility` | **1200** | ⚠️ **只覆盖 14 个奥斯曼帝王级独特科技**，对其它文明是空集。**要升兵种等级用 `ai_build_upgrade`** |
| `ai_build_siege_weapon` | `default_siege_weapon_utility` | 780 | 攻城器械 |
| `ai_build_ability` | `default_ability_utility` | 995 | 能力 |
| `ai_build_depletable_resource` | `default_depletable_resource_generator_utility` | 500 | 有限资源点 |
| `ai_build_infinite_resource` | `default_infinite_resource_generator_utility` | 500 | 无限资源点 |

> **权重低的类别要给更大的倍数**：`expansion_base` 出厂只有 80，乘 1.3 只加了 24 点，
> 很可能观察不出变化；而 `player_upgrade` 出厂 1200 看着最高，但它对多数文明是**空集**（只有 14 个奥斯曼帝王科技），推了也不会有变化 —— 这是 2026-11-30 连推三轮无效果的真因。
> 插件会在小改动上提示这一点。
>
> **不暴露的 3 个**：`weapon` / `entity` / `securing_structure` —— 出厂值 `-1` 是「关闭」哨兵。

> ⚠️ **`AIPlayer_SetStrategicBaseIntention` 收 player，但 `PushScoreMultiplier` 那一族收
> `AIPlayer*` 句柄（来自 `AIPlayer_GetLocalFromPlayer`）。** 传 player 表会报
> `Invalid parameter 1 (type expected=AIPlayer*, received=table)`。两者不可互换。

### 7.1 指挥通道与预判（指挥官必读）

> **⚠️ 多人局警告：本节描述的 `target` 通道在多人局是关闭的。**
>
> `feiyu_intent` 带 `targetKind`/`targetX`/`targetZ`/`targetPlan`/`targetLeash`/`targetRange`
> 任何一项，在多人局都会返回 `ok:false`、`wrote:[]`，一个字都不写。
> 原因见 §一之二：`Encounter` 是 Lua 层对象、不参与锁步复制，部队一动两端就分叉。
>
> **⇒ 多人局里你能用的是 `pose` + `gather`**：
> 让 AI 自己攒兵、自己找目标打，但**不能点名打哪个点**。
> 下面的 `target` 表格只适用于**单人局**。


**只有一条通道：`feiyu_intent`。** 它落到引擎的 `Encounter` 上（AI 自己的任务系统），所以挂上去
就不会被内置 AI 重新分派抢走。节拍：1 拍 = 5 秒（单人默认），多人 2 拍 = 10 秒。

| 你想干的事 | 写法（`feiyu_intent` 参数） |
|---|---|
| 走去某个坐标 | `targetKind:'point'` + `targetPlan:'Move'` |
| 打某个点周围 / 想接战 | `targetKind:'point'` + `targetPlan:'Attack'` + `targetRange:30` |
| 撤兵 | `point` + `Defend` + 后方坐标 |
| 守一条线 | `point` + `Defend` + `targetLeash` 60~80 |
| 打某个目标 | `enemy_army` / `enemy_tc` / `enemy_building` / `enemy_king` + `targetPlan:'Attack'` |
| 解除任务 | `targetKind:'none'` |

### 7.1 之二、★ 判断 pose 是否生效：看产出端，不看位置端（2026-12-03 实测）

**⇒ 这一条是压测里一个指挥官用一整局的代价换来的，它自己就犯过一次。**

| 看这个 | 能不能用来判断姿态生效 |
|---|---|
| `comp=` 兵种构成变化 | ✅ **能** |
| 资源流向（哪个资源在被大量消耗） | ✅ **能** |
| `mil=` / `vill=` 增长 | ✅ **能** |
| **`distHome` / `distEnemy` / `army pN at=`** | ❌ **不能** |

**⇒ 多人局没有 `target` 通道时，部队位置的主动权**不在 pose 手里**。**
**⇒ 用位置判断姿态，会得出完全相反的结论。**

### 实测的姿态有效性（v41，多人局，无 target）

| 姿态 | 效果 |
|---|---|
| **`ranged`** | ✅ 从零起兵最有效（`mil 1→40`、`vill 7→34`） |
| **`defense`** | ✅ **唯一一个真按字面意思执行的**（`distHome 344→211` 然后冻住） |
| `combat` | ⚠️ 造兵有效，**部队推不动** |
| `offense` | ❌ **7 拍净推进 21 格**，等于零 |

**⇒ 多人局的默认姿态建议给 `defense`，`ranged` 只作「`mil≈0` 需要从零起兵」的临时手段。**

### 两条配套的判读纪律

**① 第一指标用 `comp`，不是 `mil`/`hp`。**
决定性损失全部来自克制链，而克制链在 `comp` 里，不在总数里。
（实测：某指挥官 tick≈82 才第一次看 `comp`，那时已经亏了两轮 5:1 和 11:3。）

**② gather 权重跟着「主力兵种吃什么」走，不是「现在哪个资源最低」。**
主力兵种会变（比如从吃金的武士换成吃食的弓骑），追当期最低项会追一个错的信号。

---

#### 两条警告（写错不报错，只是兵不动）

1. **`Move` 是移动任务，不是接战任务。** 想让部队边走边打就挂 `targetPlan:'Attack'`。
   实测 2026-11-30：一整局 `attacked=0 fired=0`、66~89 个兵从敌人身边走过 —— 因为没人给它们攻击任务。
2. **坐标是相对自己 TC 的偏移**（`ai_target_x/z`）。`feiyu_status` 的 `unitsByPlayer` / `army pN`
   给的是**绝对世界坐标**，直接拿来填会让兵跑到地图角落。

#### 已经没有的东西（别再找）

逐编队下令那条通道（能点名某个编队、9 个动词：move / attackmove / attackpos / attack / hold /
retreat / stance / stop / gather）**于 2026-12-01 整条移除**。原因不是它慢，而是它**从根上无效**：

```
Encounter 钉住时（TGT p1 -> point|0,0|Defend|246）：
  move       distHome 31 -> 23        ← 被钉住，动不了
  freemove   distHome 23 -> 33 -> 32  ← 仍然卡住
  AIPlayer_RemoveSquadHomebase: pcall=true ret=nil aip=true  ← 调用成功但无效
无 Encounter 时：
  move 到 (150,150)  distHome 17 -> 41 -> 79  ← 能动
```

⇒ `LocalCommand_*` 压不过内置 AI 自己的 `Encounter`。模组侧（v16）已摘掉整条 ORDER CHANNEL，
插件侧的工具也已删除。**别再提那条通道，也别再用「细路径」「快路径」这些叫法。**

#### 三个预判能力：什么时候看哪个

| 你现在想知道 | 用什么 | 关键限制 |
|---|---|---|
| 敌军在往哪走、还有几秒到我这 | `feiyu_status` 的 `armyTrend.byPlayer[N]` | `velocity` / `etaToOurTC` 为 `null` 时**一定带 `velocityReason` / `etaReason`**（热身中 / 采样太近 / 正在远离），别把 null 当 0；`newData=false` = 同一个 tick 不是新数据 |
| 提前把兵放到敌人 N 秒后会到的位置 | `feiyu_intent` 的 `leadSeconds` | **只在 `targetKind='point'` 上有意义**；上限 60 秒；速度数据超过 30 秒算过期（会告警、坐标按原样写入） |
| 一次排好「先守到 400、到点再攻」 | 意图文件里的 `ai_stage_*`（模组侧） | `at` 是**模拟 tick**（8 sim tick/秒，400 ≈ 50 秒），**不是「拍」**；上限 8 段；过期阶段会**立即应用并打 EXPIRED**，不会静默丢弃 |

**什么时候该看趋势**：每次读 `state.txt` 顺手看一眼 `armyTrend.byPlayer` 里最近的那支敌军。
`etaToOurTC` 是**决策量**（该不该回防），`approachSpeedGps` 是**强度量**（它是压过来还是路过）。
只看位置分不出「正在接近」和「刚好在那儿」—— 那正是 10 秒空档最坑的地方。
（`events[]` 里记的是缓冲事件：坐标跳变 / `at=` 变垃圾 / 玩家消失，用来解释「速度为什么是 null」。）

**什么时候该设伏**：你**先**决定在某个点打，再用 `leadSeconds` 把它推到敌人会经过的位置。
**它是设伏，不是追人** —— 用 point 追移动中的敌人会震荡：实测每 35 秒改一次坐标，
部队 `distHome` 在 40~106 之间来回摆，5 分钟没接上。
`leadSeconds` 该取**我军赶到那个点的秒数**（骑兵约 6 格/秒），不是敌人到达的秒数。

**什么时候该排时间线**：你**已经知道整条计划**（`at=400` 转攻、`at=900` 转经济），
而且不想让 DSH 在那个瞬间必须醒着 —— 排进 `ai_stage_*` 后到点由模组自己切。
⚠️ 阶段定义**只发射一次**（打一次日志、报一次 EXPIRED），但**效果每个 pass 都要重新合成**：
`AI_ApplyMultiIntents` 每个 pass 都会从文件重建整个意图表，只合并一次的阶段会在 5~10 秒后被扁平值覆盖。
写法：`ai_stage_count` 之后逐段 `ai_stage_<n>_at` + `ai_stage_<n>_<扁平键去掉 ai_ 前缀>`。
机制细节见 `docs/DETAIL.md` §4.5。

#### 指挥攻击的默认口径

**攻击默认用 `targetKind:'enemy_army'` + `targetPlan:'Attack'`** —— 它**每拍重解目标、会自己追人**。
要守住某条线就 `point` + `Defend` + 小 `leash`；要脱离就 `point` + `Defend` 到后方坐标。
（与战法库 `str_076` 同口径。）

**判断打得好不好，`attacked` 不可靠** —— 它只统计**存活**编队，被歼灭时反而显示 0（`eng_211`）。
要用三个量同向：`CF` 的 `mil` + 面板 `hp` + `army pN n`。

#### 两个分叉源（多人局为什么必须靠广播）

| # | 分叉源 | 现状 |
|---|---|---|
| ① | 逐编队下令的 `LocalCommand_*` 只改本机模拟 | **这条路已整条移除**（模组 v16 摘掉 ORDER CHANNEL + 插件侧删掉工具，见 `docs/DETAIL.md` §4.1）。当时是靠模组在多人局整段跳过 orders 文件挡住的（`ORDERS disabled: multiplayer`） |
| ② | 广播载荷字段不全 → 两台机器跑两套 AI | **已于 v11 修成 12 字段载荷**：`targetX/Z`、`build_*`、`ability` 原来从不过线，于是发送端军队出发、对端目标为空（`AI_ResolveTarget` 的 point 分支要求坐标非 nil）⇒ 掉同步。现在对端拿到的是同一份意图 |

### Encounter 四步（缺一步就报错）

```lua
import("core_encounter.scar")            -- 不能带 scar/ 前缀
Encounter_Init()                          -- 必须手动调，它中间 import 不会自动初始化
local enc = Encounter_Create(ally, nil, {
    plan = "Attack",                      -- 首字母大写；可选 Attack/Defend/Move/TownLife/DoNothing
    target = pos,
    combatRange = 30,                     -- 必须非零
    leashRange = 80,                      -- 必须非零
    attackMove = false,
}, "名字")
Encounter_AddSquad(enc, squad, false)
Encounter_Start(enc)
```

### 观测字段（state.txt）

```
tick= / simtick= / simtick_api=
civ=<文明>  map=<地图名或 ?>
slots=<接管栏位>            ← 插件据此判断单面还是双面
pN <rel> <civ> age= F W G S vill= mil= bld= hp= pop=cur/cap dVill= dMil= dHp=
   bldg barracks=1 house=3 ...  ← ★ 按类型的建筑明细（单人版 v48 起）
   comp=... sampledAt=N lag=N
   units=...                 ← 兵种明细（带 hp/移速）
   king=... / king=GONE
units pN <id>:<短蓝图>,...   ← ★ 编队注册表（人工排查 / 日志对照用）
pose= / gather= / strength=
sync= / ourArmy= / distHome= / distEnemy=
army pN n= at= distToOurTC=
enemyKing=pN at=x,z distToOurTC=n   （或 not-visible）
alerts= / selfcheck= / matchOver= / intent= / aip= / control=
```

- **`bldg`**（单人版 v48 起）按类型的建筑明细，**紧跟玩家行**，如
  `bldg barracks=1 archery_range=2 house=3 tc=1`。
  **它是「这个玩家为什么不出兵」这个问题的分水岭** —— 两种解释给出**相反**的处置：

  | 看到 | 结论 | 该做什么 |
  |---|---|---|
  | 有 `house`、**没有** `barracks/archery_range/stable` | 建造预算被别的类别挤走了 | 推 `build.production`（`feiyu_intent({buildPhase:'army'})`） |
  | **有** `barracks`、但木/金见底 | 资源饿住，建筑白造了 | 改配比救木/金，**别加建造倍数**（会雪上加霜） |

  没有这行时只能看 `bld=19` 猜。**多人版模组不写这行**（`buildingDetail` 是 `null`）——
  那是设计，不是缺陷。
  **恒等式**：`Σ(bldg 各项) == 该玩家的 bld=`，对不上就是观测层出问题了。
- **`selfcheck`** `ok` 或 `CONFLICT <code>,...`。**看到 CONFLICT 就别信周围的字段** ——
  说明模组自己发现「记下来的事实」和「对外输出的字段」对不上，去 scarlog 查原始事实。
  已知 code：`matchover-stale` / `gameover-no-result` / `intent-never-applied` /
  `intent-stalled` / `comp-stale-pN` / `slots-lost`
- **`alerts`** 逗号分隔：`enemy_army_near` / `wood_low` / `no_army` /
  `combat_loss_pN` / `villager_loss_pN` / `unit_batch_loss_pN`
- **`matchOver`** `unknown|win|lose`。**这是唯一允许 goal 完成的信号**。
  ⚠️ 它描述的是**锚点那个 AI** 的胜负，不是「人类所在队伍」的 —— 双面接管时两者可能相反。
- **`intent`** `off|pending|on`。**`off` 时上面的 `pose=`/`gather=` 只是配置文件里的值，
  管道并没在跑** —— 别把配置当成现状
- **`dVill`/`dMil`/`dHp`** 是**两拍之间的差**，不是累计。`dHp=-800` 表示这两拍掉了 800 血
- **`sampledAt`/`lag`** 阵容数据是每 6 拍采样一次的，`lag` 告诉你它有多旧

> **标签必须无歧义**：`ours` 是我们驱动的 AI，`human` 是挂机的人类旁观者。
> 曾用 `own` 表示人类，结果两位参谋各自都把「own」理解成「我们的」，去分析一个永远不动的玩家。

### 按玩家下发意图（多 AI / 双面必需）

每个受控 AI 一个文件 `userdata:strategy_p<N>.txt`，只写意图键：

```
ai_intent_enable=1
ai_gather_food=0.45
ai_gather_wood=0.30
ai_gather_gold=0.23
ai_gather_stone=0.02
ai_pose=age_up
ai_pose_weight=0.85
```

- 小脑每 **1 拍（5 秒，单人）/ 2 拍（10 秒，多人）** 重读并应用一次，**可以中途改**
- 人类槽位会被识别为 `no AIPlayer` 并**优雅跳过**（只打日志，不报错）
- `strategy.txt` 仍作为旧版单玩家配置保留

### 开发开关

`strategy.txt` 里写 `feiyu_force=1` 可强制开启意图管道（模式选项是真开关，但要翻它得操作大厅 UI）。
日志会醒目打印 `forced ON by strategy.txt (DEV switch)`，不会被静默使用。

---

## 7.6 大厅选项：谁在执行（2026-11-29 实测定界）

RDO 里声明选项**只是让大厅显示**。执行分两类：

| 类别 | 选项 | 谁执行 |
|---|---|---|
| 纯开局状态 | `option_resources`（初始资源）、`option_start_age`（起始时代） | **引擎自己**，声明即生效 |
| 需要过程中判断 | `option_fow`（战争迷雾）、`option_score`（计分）、`option_visual`、**全部 `option_win_condition_*`** | **必须模式脚本自己实现** |

证据：游戏自己的 `standard_mode.scar` 就是手写 `FOW_ExploreAll()` / `player.scarModel.show_actual_score = true` / `Core_SetPlayerDefeated()`。

**加新选项类型的正确做法**：去 `engine/archives/reflect.sga` 解出 `reflect.db`（18 MB 明文），查 `WinCondition::*OptionUIDescriptor` 的字段表。别猜。

## 7.7 复用游戏自己的模式逻辑（省一个数量级）

模组可以 import 游戏自带模块（实测六个全 `ok=true`，**不能带 `scar/` 前缀**）：

```lua
import("gameplay/score.scar")          -- 计分板机制
import("gameplay/vision.scar")         -- 共享视野（原版靠双方各建市场）
import("winconditions/annihilation.scar")
import("winconditions/regicide.scar")  -- 弑君：刷国王 + 击杀判定 + 人口奖励
import("winconditions/conquest.scar")
import("winconditions/wonder.scar")
import("winconditions/religious.scar")
```

每个模块用 `Core_RegisterModule("Name")` 自注册；然后按大厅选项 `Core_UnregisterModule("Name")` 掉不勾的 —— **这正是 `StandardMode_OnGameSetup()` 的做法**。

⚠️ 顺序有讲究：先 `Core_RegisterModule(自己的模块名)` 再 import，这样自己的 `OnGameSetup` 先跑（官方注释："Call this before importing vision.scar"）。

⚠️ 布尔选项的运行时形态**就是纯 `true`/`false`**（不是 `.bool_value`/`.value`/`.is_on`），直接判存在性即可；枚举选项用 `opt.enum_value == opt.enum_items.<具名键>` 做符号比对，别硬编码索引。

---

## 八、不要做的事（都试过了，别再踩）

| 死路 | 为什么 |
|---|---|
| 换 AI 的 Lua 人格 | 模组放 `ai/personality/*.scar` 会让**整个模组加载失败** |
| 难度下拉加自定义项 | `AI_SetDifficulty` 返回 ok=true 但值不变，引擎固化 |
| attrib `.rgd` 覆盖 | burnproj 只收 `attrib\*.xml`，且 attrib 源 XML 游戏没发布 |
| 逐单位微操 AI 的兵 | 命令被内置 AI 下一个 tick 重新派回；要用就走 **Encounter** |
| 试图 `import` 模组自带文件 | 能烧进 sga，但运行时 `file failed to open` |
| `AI_SetPersonality` 传错名字 | **不报错**，静默把 AI 换成 `default` 人格（可能是弱版）。每次设完必须回读确认 |
| 硬编码玩家号 | 大厅每局会重排玩家索引，曾因此给**敌人**调了一整局经济。必须按队伍关系选 |
| 碰内存 | 只用游戏自己的 API（模组 + Scar），不做任何外部读写 |

---

## 九、排障

| 症状 | 先查 |
|---|---|
| 小脑不写 `state.txt` | 日志里有没有 `Registering module Mod`；没有 = 模组没加载 |
| 参谋读错对象 | `state.txt` 的 rel 标签是不是 `ours/human/enemy` |
| 命令发出但没效果 | 是 Encounter 还是裸命令？裸命令会被 AI 抢回 |
| 孙代理派不出来 | `maxDepth` 是不是还是 1 |
| 方面军被淹 | 参谋是不是没做「只报变化」 |
| 战况异常差 | 大厅里我方 AI 的难度是不是被设成了低难度（我们的控制是**加法**，底子差就整体差） |
| **DSH 没被唤醒** | `feiyu_wake.txt` 时间戳有没有更新。**更新了却没人唤醒** = 插件轮询的问题；**没更新** = 模组没跑到 tick 4 |
| **部队一步不动**（最易误判，见下节） | 按 9.1 的五步查，**不要**先怀疑姿态 |
| **`state.txt` 里 `bld=0`** | 玩家明明有建筑却扫到 0 ⇒ 观测层被关了（9.1 第②步） |
| **`alerts=no_army` 但明明有兵** | 同上，观测层被关 |
| **`intent=pending` 永不转 on** | 意图绑定没执行（9.1 第③步） |
| **双方零掉血但真的在打** | `[AI] CF` / `[AI] POSE` 零行 ⇒ 指标函数被门挡住。用两次 `hp=` 差分交叉验证 |
| 大厅选项勾了没反应 | 分两类：**资源/起始时代**引擎自己执行；**迷雾/计分/全部胜利条件**必须脚本执行（见 7.6） |
| 模组"看起来加载了"却行为不对 | `mods_meta_data.lua` 里是不是**同时启用了两个** modKey（本地版 + 订阅版） |

---

## 9.1 「部队不动」的五步诊断（2026-11-29 用一整天换来，按顺序查）

**这是最容易误判的症状。** 现象：指挥者下了 `enemy_army + Attack`，`[AI] TGT ... squads=88` 也正常打印，但双方零掉血、`attacked/fired` 零行。

| 步 | 查什么 | 判据 | 结论 |
|---|---|---|---|
| ① | `state.txt` 里 `[AI] CF` / `[AI] POSE` 有没有出现 | 一条都没有 | 观测层被关了，跳到② |
| ② | `bld=` 是不是 0 | 玩家有建筑却是 0 | **`aiDrive=false`** —— 它门控 166 行（扫描/绑定/POSE/CF/WriteState） |
| ③ | `intent=` 是什么 | `pending` | **`aiIntentOn=false`** —— `AI_ApplyAIIntent()` 第一道 return，绑定永不发生 |
| ④ | 谁在写 pose | 日志里 `AII pose=X` 与 `MI APPLIED ...|Y` 矛盾 | 遗留 `strategy.txt` 在覆盖（它每 tick 应用，而 `strategy_pN.txt` 只在内容变化时应用） |
| ⑤ | `squads=` 变不变 | 满编 88 → 24 → 21 | 这个数**跟着真实战损同步**，是唯一不依赖观测层的活信号，用它做战损表 |

**根因几乎总是 ② 和 ③：`ai_drive` 与 `ai_intent_enable` 不是普通配置，是两个隐式使能总闸。**
它们唯一的读取点在 `AI_ReadStrategy` 里；一旦那条路径被跳过（例如为了不让旧文件覆盖而 `return`），**这两个闸就停在初值 false**，而且没有任何报错——表现就是"机器在跑、兵不动"。

---


### 写「超时保护」之前先问：它触发得起来吗

**2026-12-03 实测（在 M6 的回归用例里挖出来的）：**

`
await 已 resolve 的 Promise  ⇒ 纯微任务循环
微任务队列永远不空           ⇒ 宏任务（setTimeout）永远轮不到
⇒ 任何基于 setTimeout 的超时看门狗，在这种循环里都是死的
`

**⇒ 后果：「回归器跑完了、说 PASS」可能意味着「它根本没检查过」—— 有 bug 时它会挂死，
而不是打印 FAIL。**

**⇒ 让 stub 每轮 wait new Promise(r => setImmediate(r)) 让出一个宏任务，看门狗才真的有牙。**

**⇒ 验证办法只有一个：把修复点在内存里复原成旧行为（mutation），要求它必须从 PASS 变成 TIMEOUT。
「跑完了没报错」不是证据。**

**⇒ 判断卡死的两种形态（这是「该改循环还是该查 agent 层」的唯一依据）：**

`
整局不推进，seatCalls 也不再增长  ⇒ agent 层真卡死（await 停在永不 settle 的 Promise）
进程活着，seatCalls 疯涨         ⇒ 循环上界写错（而且此时连定时器都进不去）
`

## 十、成本参考

| 场景 | 实测 |
|---|---|
| 每阵营 3 席，双面 8 并发，5 分钟演练 | 21 次请求 / 1003 万 tokens / **¥1.03** |
| 折算 | 约 **¥0.058 / 参谋轮** |

> **代理少 ≠ 便宜**：实测 20 个代理各看一行 ¥0.018/轮，6 个代理管全局 ¥0.058/轮。
> 因为职责范围变大后思考深度变深（出现了交叉互证、自我纠错）。
>
> **真正该省的不是「少开代理」，而是「别让参谋跑得那么勤」。**
> 这套玩法定位是「一个人同时遥控整个战场」，属于极端场景 —— UI 已用红字警告消耗极大，
> 玩家乐意这么玩就该付出对应代价。
