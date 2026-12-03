# 大肥鱼指挥官 · 详细说明

本文是插件的设计说明与踩坑记录。**玩家向的安装步骤看 [README](../README.md)。**

---

## 0. 两个出厂前提

### 0.1 游戏必须加 `-dev`


**《帝国时代 IV》只在开发者模式下才执行模组自带的 Scar 脚本。**

实测（同一台机器、同一局、唯一差别是启动参数）：

| 启动方式 | `state.txt` | `feiyu_wake.txt` |
|---|---|---|
| 无 `-dev` | 对局跑了 **90 秒，从未出现** | 从未出现 |
| 有 `-dev` | 开局 **5 秒内**必出 | 开局写出 |

不开 `-dev` 时症状很迷惑人：**游戏模式能选、对局能开、AI 也照样打，但模组一行代码都不运行**
（`Win Condition Name: test1` 照样出现，因为那只是数据包被加载了，不是脚本被执行）。

**加参数**：Steam 库 → 右键游戏 → 属性 → 通用 → 启动选项 → `-dev`。多人时双方都要加。

> 副作用是正面的：这道门槛天然过滤掉想用模组作弊的人；而两台都带 `-dev` 的联机同步正常（已反复实测）。

---

### 0.2 委派深度必须 ≥ 2

编制是 `lead(0) → 阵营指挥官(1) → 参谋(2)`，而 **`@deepseek-ai/dsh-subagent` 的 `maxDepth` 出厂默认是 1** ——
子代理派不出孙代理，参谋根本建不出来，整套编制会静默塌成两层。

**本插件不去改它** —— 那属于安装者自己的 profile，插件越权覆盖别人的委派设置不合适。
请安装者自己加：

```yaml
# ~/.dsh/profiles/<你的 profile>/cordis.patch.yml 末尾
- id: subagent
  config:
    maxDepth: 2
    maxActiveSubagents: 16
```

⚠️ 提醒：`config` 是**整体替换**而非深合并，而该插件只有这两个字段，所以两个都要写全。
两个都是 volatile 字段，改完即时生效，不需要重启 DSH。

**兜底**：`feiyu_mission` 会调 `ctx.get('subagents').resolveMaxDepth()` 读实际生效值，
不足 2 时会在返回的 `playbook` **最顶部**写清「当前是多少、要改成什么」，不会静默失败。

---

## 1. 定位

把《帝国时代 IV》**内置 AI** 变成可指挥的搭档。

不替换 AI、不改游戏数据、不碰内存：大脑在 DSH，决策落在**意图文件**，
游戏内的模组负责把文件内容翻译成引擎的 AI 参数调用，执行仍然由游戏自己的 AI 完成。

> 一句话：**大脑决定 WHAT，模组负责把 WHAT 交给引擎，引擎自己决定 HOW。**

---

## 2. 必须同时具备的三件东西

| # | 组件 | 缺了会怎样 |
|---|---|---|
| ① | **DSH** | 没有大脑，没人做决策 |
| ② | **本插件** | 大脑与游戏之间没有桥；也没有目录检测、战报归档、唤醒等能力 |
| ③ | **游戏内「大肥鱼」模组** | 游戏里没有「大肥鱼」模式，引擎侧没有执行体 |

**三件都装上就完整可用。** 多人时只有指挥者需要 ① ②，其他人只装 ③。

> 早期版本曾以为还需要「VPS 中继」做跨机意图同步，后来又以为「AI 必须托管在指挥者机器上」。
> **两条都已被实测推翻** —— 见第 3 节与第 6 节。

---

## 3. 谁在模拟 AI，以及跨机怎么指挥

引擎 API 写得很直白：

```
AIPlayer_GetLocal( PlayerId )         → Returns the LOCAL AIPlayer
AIPlayer_GetLocalFromPlayer( Player ) → Returns the local AIPlayer
```

**每个 AI 的逻辑只在一台机器上跑。** 所以每台机器只对**它模拟的那些 AI** 拿得到句柄。
但这只影响「在哪应用」，不影响「能不能指挥」：

| 情形 | 本机怎么做 |
|---|---|
| 这个 AI 由本机模拟 | 读意图文件 → 直接应用 |
| 这个 AI 由对端模拟 | 读意图文件 → **广播**（`AI_BroadcastIntent` / `GE_BroadcastMessage`）→ 对端应用 |
| 单机且没有句柄 | 无解，真的指挥不了 |
| 多人但本机不是广播权威 | 无解（发不出去），换房主 |

**实测（2026-11-30，两台真机）**：A机 指挥本地的 p4，同时把 p3 的意图广播出去，
B机 收到 `NET intent received for p3` 后指挥它模拟的 p3 —— 两台锁步，零分叉。

> 这块早期判错过一次：曾结论「广播通道对模组封闭」（8 种方式全失败），
> 于是绕开它去设计 VPS 中继。**真因是发送函数被更早的权限闸门跳过了，从未真正执行。**
> 教训见第 6 节末尾。

### 插件如何判定「能不能指挥」

模组把检测结果写进 `state.txt`，插件合成一个结论字段 `canCommand`：

```
complete = tick= / modver= / sync= 三行都在        这一份 state.txt 读全了没有
aip=ok / NOT-LOCAL / n/a / unknown        本机是否直接模拟这个 AI（**没有这一行 ≠ 已绑定**）
sync=multiplayer role=authority|client    多人？是不是广播权威？
sync=single-player                        单机

canCommand = complete
           且 aip 这一行存在、且不是 n/a
           且 (aip=ok  或  (多人 且 本机是权威))
```

- `feiyu_status` 返回 `canCommand` + `aiHostWarning`，外加两个诊断字段：
  `complete` / `completeMissing`（缺哪几行）、`aipLineMissing`（是不是根本没有 `aip=` 行）
- `feiyu_mission` 只在 `complete=false`（**单独一步，先说「等一拍重读」**）或
  `canCommand=false` 时抛错，并说明是哪一条不满足
- 参谋团提示词也以 `canCommand` 为唯一判据

> **为什么 `complete` 要单独存在**：模组是**整篇重写** `state.txt`（没有临时文件 + 原子替换），
> 所以「读到正在重写的那一份」是常态。而缺失行的字面值会让判据撒谎 ——
> `!''.startsWith('n/a') && '' !== 'unknown'` 两条同时为真，`aiBound` 就变成了 `true`。
> 2026-12-01 修掉的就是这一类：多人权威机上 `canCommand=true`，`feiyu_mission` 的前置被放行，
> 整局在指挥一个不存在的绑定。**「这份文件没说」和「这份文件说没有」必须分开。**

> 这条纪律来自本项目最贵的一次教训：**「看起来在跑，其实什么都没做」比直接报错浪费得多。**
> 但反过来同样有害 —— **把能做的事说成不能做**，会让玩家在完全可用的场景里被劝退。

---

## 4. 工具

一共七个。`feiyu_status` / `feiyu_mission` 管「看」和「开局」，`feiyu_intent` 是**唯一的下命令方式**，
其余四个是查书、战报、淘汰、自转。

| 工具 | 一句话 |
|---|---|
| `feiyu_status` | 读战况 + 判据（`canCommand` / `selfcheck` / `situations` / `unitsByPlayer`） |
| `feiyu_mission` | 开始指挥：种意图、给编制手册、把「注入了哪几条」落盘 |
| `feiyu_intent` | **唯一的指挥通道**：姿态 / 配比 / 目标 / 14 类建造倍数 / 能力开关（约 1 拍 = 5 秒） |
| `feiyu_doctrine` | 随时检索战法库（不占开局注入位） |
| `feiyu_curate` | 汇总战报 |
| `feiyu_prune` | **淘汰辅助**：按命中数据列候选、打可逆的 `retired` 标记 |
| `feiyu_goal` | 让子代理自转（系统 `create_goal` 对子代理永久禁用） |

### `feiyu_status`
读 `state.txt`：每个玩家的资源/村民/军队/耐久、`strength`（引擎综合战力比）、
`hp=` / `units=`（每种单位实时血量与移速）、警报、`aip=`、`sync=`。

返回里还带三行排查信息：`gameDir`（实际生效目录）、`gameDirSource`（自动检测/设置页填写）、
`reportsDir`、`doctrineLib`。

**另有四个派生字段**（都是插件算的，不是模组给的原始值）：

| 字段 | 含义 |
|---|---|
| `canCommand` | 本机能不能真的指挥（见第 3 节的合成规则） |
| `complete` / `completeMissing` | 这一份 `state.txt` 读全了没有（缺 `tick` / `modver` / `sync` 任一行 → `false`，半截文件就是这个形态） |
| `selfcheck` | `ok` / `CONFLICT` / `absent` —— **模组自检**，见 4.1 |
| `situations` | 当前战况推导出的情境标签，可直接拿去喂 `feiyu_doctrine` |
| `unitsByPlayer` | 每玩家的编队注册表（`id` + 短蓝图名），人工排查 / 日志对照用 |

### `feiyu_mission`
参数：

| 参数 | 说明 |
|---|---|
| `players` | 槽位数组，如 `[3]` 或 `[1,3]`（多 AI 同时接管） |
| `playerIndex` | 单槽位简写，保留兼容 |
| `doctrine` | 战法文本；**省略则自动从战法库检索 12 条**（受 6000 字符预算限制） |
| `matchId` / `statePath` / `maxRounds` | 覆盖项 |

行为：
1. 读 `state.txt`：先检查 `complete`（缺 `tick` / `modver` / `sync` 任一行就是**半截文件**，
   这一步单独报错 —— 正确动作是「等一拍重读」，而不是「去大厅设接管」），再**硬性检查** `canCommand`
2. 为每个槽位种一份初始意图（`economy` 起步，避免参谋团起势前 AI 空转）；
   **不是本轮目标的槽位写成 `ai_intent_enable=0`**（见 §6 的残留文件条目）
3. 返回一份**编制手册**（`mode:"playbook"`）—— 调用方把它原样交给阵营指挥官
4. 把「本局注入了哪几条战法 + 当时的局势」落盘到 `<reportsDir>/<matchId>/doctrine.json`

> 早期版本会尝试直接启动 `workflowEngine` 并返回 `mode:"handoff"`。
> 已改成永远返回 playbook —— 让调用方自己决定怎么派活，比插件猜更可靠。

### `feiyu_intent` —— 唯一的下命令方式

```js
feiyu_intent({
  player: 1,                        // 或 players: [1, 3]
  pose: 'age_up', poseWeight: 0.85,
  gather: { food: 0.45, wood: 0.35, gold: 0.15, stone: 0.05 },
  build: { production: 1.25, popcap: 1.4 },
  abilities: { market_trading: -1 },// -1 禁用，>0 重设优先级
  targetKind: 'enemy_king', targetPlan: 'Attack',
  targetRange: 30, targetLeash: 1500,
  reason: '一句话理由，写成文件第一行注释',
})
```

**它拦下这些手写时静默失效的错：**

| 硬拒 | 只警告 |
|---|---|
| 非法 `pose`（列 12 个合法名） | 单资源 > 0.45（战法库软规矩） |
| 非法 `targetKind` | `pose` 别名归一（`attack`→`offense`） |
| `point` 缺坐标 | 单资源配比和偏离 1.00 |
| **四资源之和 ≠ 1.00** | `enemy_king` 缺 leash |
| 非法 `build` 类别 | `Attack` 缺 range |
| 玩家号越界 | 建造倍数等于 1.0（没意义）/ 极端值 |

**为什么要做这一步**：意图文件一行写错（权重和不为 1、目标类型拼错），模组
**不会报错**，只是行为不对。而重载窗现在是 1 拍 = 5 秒 —— 一个错要等约 5 秒才能靠下一轮修正，
那是半个兵营的建造时间。所以「第一次就对」比「少打字」重要得多。

#### `abilities` 的两个注册表

能力名分两族，**互相查不到**：

| 族 | 数量 | 解析器 | 例子 |
|---|---|---|---|
| `attrib/abilities/**` | 979 | `BP_GetAbilityBlueprint(name)` | `monk_conversion` |
| `attrib/ai/ai_ability/**`（AIAbilityBag） | 8 | `BP_GetAIAbilityBlueprint(name)` | `market_trading` |

模组会**先试前者，返回 nil 再试后者**，并在日志里标明走的哪条：
`[AI] ABILITY p1 resolved via AIAbilityBag: market_trading`。

> 这条是实测撞出来的：最初只试第一个解析器，于是那 8 个 AIAbilityBag 名字
> **全部静默失败**（`Cannot find "market_trading"`），外面看起来只是「这个旋钮没效果」。
> 那 8 个是：`market_trading` / `monk_conversion` / `monastery_create_relic` /
> `fireship_target` / `mangonel_toggle_incendiary` / `khan_attack_speed_arrow` /
> `khan_defensive_arrow` / `khan_maneuver_arrow`。


### 已移除：`feiyu_squad`（逐编队下令）

**2026-12-01 起这个工具不存在了，也没有替代品 —— 下命令只有 `feiyu_intent` 一条通道。**

它曾经做的是「点名一个编队、下 9 个动词（move / attackmove / attackpos / attack / hold / retreat /
stance / stop / gather）」，写 `orders_p<N>.txt`，由模组执行到 `LocalCommand_*`。
那些动词**真机验过确实会执行** —— 但执行本身没有意义：内置 AI 自己的 `Encounter` 一钉住，
`LocalCommand_*` 就压不动那些兵。实验记录与定论见 §4.1。

> 这一段留着只为让后来的人别再把它加回来：**「工具说成功、实际什么都不发生」是本项目最贵的
> 失败形状**，而这条通道整条都是那个形状。它当时还带着一串只在纸面上成立的承诺
> （`lease` 授权、通配符 `*`、每 2 拍重发压住 AI）—— 全都随着这条通道一起作废了。

### `feiyu_doctrine`
```js
feiyu_doctrine()                                    // 按当前战况推情境
feiyu_doctrine({ situation: ['regicide'] })         // 用你自己的判断查
feiyu_doctrine({ keyword: '斩首' })                  // 全文搜
```
默认 8 条、上限 20。

**它解决的是一个结构性缺陷**：战法只在开局注入一次（12 条），而一局可能打 45 分钟。
`P(某条被用上) = 12/库大小` —— 库越长命中率越低。有了随时检索，这个反比关系才断掉。

### `feiyu_curate`
按 `matchId` 读战报目录，返回紧凑预览 + 战法库容量余量。用于「AI 提炼战法」这一步。

---

## 4.1 指挥通道：只有一条

**`feiyu_intent` 是唯一的下命令方式**（1 拍 ≈ 5 秒，单人默认；多人 2 拍 ≈ 10 秒）。

它写进意图文件，模组把目标翻译成引擎的 `Encounter`（`Encounter_Create` → `AddSquad` → `Start`）。
**`Encounter` 是 AI 自己的任务系统，所以一旦挂上去就不会被 AI 重新分派抢走** —— 这正是它能
替掉旧通道的原因：

| 你想干的事 | 写法（`feiyu_intent` 参数） |
|---|---|
| 走去某个坐标 | `targetKind:'point'` + `targetPlan:'Move'` |
| 打某个点周围 / 想接战 | `targetKind:'point'` + `targetPlan:'Attack'` + `targetRange:30` |
| 撤兵 | `point` + `Defend` + 后方坐标 |
| 守一条线 | `point` + `Defend` + `targetLeash` 60~80 |
| 打某个目标 | `enemy_army` / `enemy_tc` / `enemy_building` / `enemy_king` + `Attack` |
| 解除任务 | `targetKind:'none'`（模组 `Encounter_Stop`） |

> 坐标口径只有一个：`ai_target_x/z` 是**相对该 AI 自己 TC 的偏移**；而 `feiyu_status` 的
> `unitsByPlayer` / `army pN` 是**绝对世界坐标**。混用会让兵跑到地图角落。

### 为什么砍掉逐编队那条通道（实验记录，别再重做一遍）

2026-12-01 双面镜像局对照（两轮独立验证）：

```
Encounter 钉住时（TGT p1 -> point|0,0|Defend|246）：
  步骤2  move       distHome 31 -> 23        ← 被钉住，动不了
  步骤3  freemove   distHome 23 -> 33 -> 32  ← 仍然卡住
  AIPlayer_RemoveSquadHomebase: pcall=true ret=nil aip=true  ← 调用成功但无效

无 Encounter 时：
  move 到 (150,150)  distHome 17 -> 41 -> 79  ← 能动
```

⇒ **`LocalCommand_*` 压不过内置 AI 自己的 `Encounter`。** 它只在「这个 AI 没有 `Encounter`
管这些兵」那个我们控制不了的窗口里有效 —— 也就是说，它看起来能用的时候，本来就不需要它。

模组侧（v16）已经把整条 ORDER CHANNEL 摘掉（`AI_ExecOrder` / `AI_ReadOrders` / `AI_CanCommand`
和全部 9 个动词），插件侧的 `feiyu_squad` 也一并删除。留着它是最坏的状态：
**工具说成功，实际什么都不发生。**

> 配套纪律：**「先做后改」是合法操作**。反射不等斟酌，斟酌可以推翻反射 —— 但反射也只能落到
> `point` 上（撤退 = `point` + `Defend`）。否决必须写明理由，不能沉默 ——
> 否则复盘时无法区分「想清楚了」和「忘了」。

---

## 4.2 模组自检（`selfcheck=`）

本项目最贵的 bug 有九成是同一个形状：**事实记下来了，但对外字段来自另一条更陈旧的推导路径。**

所以模组每拍比对一次，把矛盾直接写出来：

```
selfcheck=ok
selfcheck=CONFLICT matchover-stale,intent-stalled
```

| code | 含义 |
|---|---|
| `matchover-stale` | 引擎已经 `gameOver`，但对外 `matchOver` 还是 `unknown` |
| `gameover-no-result` | GameOver 触发了但结果没记 |
| `intent-never-applied` | 声称在驱动，tick>240 却从未应用过任何意图 |
| `intent-stalled` | 应用过，但已经停了 300 拍 |
| `comp-stale-pN` | 阵容快照停止刷新（>120 拍） |
| `slots-lost` | 配置了接管栏位，但对外 `slots=` 是空的 |

**消费纪律：看到 `CONFLICT` 就别信周围的字段**，去 `scarlog` 查原始事实。
`feiyu_status` 会把这条警告压过其它所有提示 —— 因为矛盾意味着**整份数据都可能是旧的**。

---

## 4.3 观测字段（`state.txt`）

```
tick= / simtick= / simtick_api=
civ=<文明>  map=<地图名 或 ?>
slots=<接管栏位，tick<5 时是 pending>
pN <rel> <civ> age= F W G S vill= mil= bld= hp= pop=cur/cap dVill= dMil= dHp=
   bldg barracks=1 house=3 ...    ← 按类型的建筑明细（单人版 v48 起）
   comp=... sampledAt=N lag=N
   units=...                       ← 兵种明细（带 hp / 移速）
   king=... / king=GONE
units pN <id>:<短蓝图>,...          ← 编队注册表（已过滤 gaia）
pose= / gather= / strength=
sync= / ourArmy= / distHome= / distEnemy=
army pN n= at= distToOurTC=
enemyKing=pN at=x,z distToOurTC=n  （或 not-visible）
alerts= / selfcheck= / matchOver= / intent= / aip= / control=
```

几条读法：

- **`map=?` 是已知限制，不是 bug** —— 引擎没有暴露地图名 getter，五个候选 API 实测全失败。
  `civ=` 才是文明
- **`dVill`/`dMil`/`dHp` 是两拍之间的差**，不是累计
- **`sampledAt`/`lag`** 阵容数据每 6 拍采样一次，`lag` 告诉你它有多旧
- **`alerts`** 逗号分隔：`enemy_army_near` / `wood_low` / `no_army` /
  `combat_loss_pN` / `villager_loss_pN` / `unit_batch_loss_pN`
- **`matchOver` 描述的是「被指挥的那个 AI」，不是「人类所在队伍」** ——
  双面接管时两者可能完全相反（实测：人类那队赢了，但锚点输了，于是 `matchOver=lose`）
- **`intent=off` 时上面的 `pose=`/`gather=` 只是配置文件里的值**，管道并没在跑 ——
  别把配置当成现状


---

## 4.4 `enemy_*` 到底选谁 —— 以及为什么「双面接管 ≠ 两个 AI 互打」

这是最容易误判的一处。模组对 `enemy_*` 系列的实现是**遍历后先命中就返回**：

| kind | 遍历对象 | 命中条件 |
|---|---|---|
| `enemy_tc` / `enemy_landmark` / `enemy_building` | `_local.buildings` | 敌方（按**请求方**判）且蓝图名匹配，**第一个** |
| `enemy_army` | `idx = 1..8` 玩家 | 敌方（按**请求方**判）且有编队，**第一个** |

**所以选敌依据是「玩家/建筑的遍历顺序」，不是距离、不是威胁。**

实测 2026-11-30（三人三队：p1 team 10003 / p2 team 1 / p3 team 2）：

```
p2 在 (180,0)    → 到 p1(-180,0) 是 360 格，到 p3(-52,180) 是 294 格
                 → 选了 p1，也就是更远的那个
p3 在 (-52,180)  → 到 p1 是 221 格，到 p2 是 294 格
                 → 也选了 p1（这次恰好更近，属巧合）
```

**⇒ 三条实践含义**

1. **双面接管只保证「两个 AI 都归你指挥」，不保证它们会彼此交战。**
   只要局里还有第三方敌人（典型是观战用的人类），两个 AI 会**先合流去打它**。
2. **想要纯 AI 自战**（观察、跑 A/B 对照）：不要放第三方敌人。
3. **想让指定 AI 打指定对手**：用 `ai_target_kind=point` 直接给坐标，
   别指望 `enemy_*` 帮你挑 —— 它挑的是遍历顺序上最先遇到的那个敌人。

**反过来说，这个行为在合作模式下是优点**：AI 队友和 AI 敌人都优先处理人类威胁。

> 早期版本还有个更严重的错：`enemy_*` 用**单一全局玩家**（`_local.aiIntentP`）判敌友，
> 于是双面接管时**其中一个 AI 会把自己当敌人**，把军队派向自己的基地 ——
> 两个 AI 从头到尾没真正交战。现在改成按**请求方** `it.p` 判，
> 已实测确认两边都不再自指（`TGT p2 at=-180,0` / `TGT p3 at=-180,0`，都指向真敌人）。

---

## 4.5 三个预判能力（以及两个分叉源）

### 为什么需要预判：那 10 秒空档

管道的两头都有延迟，而且方向相反：

```
你读 state.txt   →  已经是 ≥5 秒前的快照（模组每拍重写意图，1 拍应用一次）
你写意图文件     →  5~10 秒后才生效（单人 1 拍 = 5 秒，多人 2 拍 = 10 秒）
                  ⇒ 中间约 10 秒，是「你看到的世界」和「你的命令生效时的世界」之间的空档
```

10 秒里能发生什么，是有具体数字的：

- 骑兵 **8 秒跑 40 格**
- 一场遭遇战 **15~30 秒**打完

⇒ 这 10 秒正好盖住一次小规模交战。只拿快照下命令，等于永远在打上一拍的仗。

三个能力分别补这个空档的三个不同位置：

| 能力 | 补哪一段 | 一句话 |
|---|---|---|
| **A 趋势外推** | 「我读到的是几秒前的」 | 把连续采样拼成速度，告诉你敌人**正往哪走**、还有几秒到 |
| **B `leadSeconds`** | 「我的命令到得晚」 | 把目标点推到敌人 N 秒后会在的位置 |
| **C 定时意图** | 「DSH 必须恰好在那几秒醒着」 | 计划提前写进文件，到点由模组自己切 |

---

### A. 趋势外推 —— `feiyu_status` 的 `armyTrend`

原料是 `state.txt` 里模组每拍重写的 `army pN n= at=x,z distToOurTC=`。
插件在模块级环形缓冲里留最近 **5 次**采样（5 拍 = 25 秒的窗口，已经比大多数遭遇战更长），
所以**趋势需要连续读**：第一次读必然没有速度，第二次才有。

| 字段 | 单位 | 什么时候是 null / 特殊值 |
|---|---|---|
| `velocity` | 格/秒（含 `x` / `z` 分量与 `speed`） | 采样不足 |
| `etaToOurTC` | 秒 | **正在远离时是 null** —— 不编一个假的到达时间 |
| `approachSpeedGps` | 格/秒 | `distToOurTC` 每秒缩短多少，`> 0` = 正在接近 |
| `milPerMin` / `bldPerMin` | 每分钟增减 | 该玩家的 `mil` / `bld` 有一端读不到 |
| `sampleAgeSec` | 秒 | 这条速度基于多久之前采到的数据 |
| `windowSec` | 秒 | 算速度用了多长的时间窗 |
| `status` | `ok` / `warming-up` / `interval-too-short` / `no-data` | —— |
| `events[]` | 文本 | 缓冲事件：tick 回退（换局）/ 坐标跳变 / `at=` 变成垃圾 / 玩家消失 |

单位不让人猜：数组形态写在 `armyTrend.units` 里。

**每个 null 都带理由**（`velocityReason` / `etaReason`）—— 这是本项目的头号教训：
静默的 null 会被下游当成 0 用，而「敌人静止」和「我不知道」是两个完全相反的事实。

三条判据都是踩出来的，写代码时别改：

1. **按 `tick=` 判断新旧，不看文件 mtime。** 同一个 tick 读两次拿到的是同一份数据；
   照常推样本会把速度算成 0 —— 那是在谎报「敌人静止」，比 null 危险得多。
   （`armyTrend.newData=false` 就是这种情形，速度**不会**被重算。）
   ⚠️ `newData` 的判据是模块级计数器 `ARMY_LAST_FILE_TICK`，所以**换局时必须一起作废**：
   新一局 tick 从 0 开始，`0 > 上一局的 200` 恒为假，`newData` 就长期谎报 `false`，
   还给出「同一个 tick 又读了一次」这种具体但错误的解释。tick 回退时置回 `null`，
   `events[]` 里会留一条「tick 回退」。
2. **采样间隔 < 2 秒不算速度。** 整数格量化 + 质心抖动会淹没信号，等下一次。
3. **坐标跳变必须重置缓冲。** 否则会算出几百格/秒的速度，再把部队派到地图外面去。
   阈值：单次位移 > 25 格且 > 15 格/秒（state.txt 里最快的兵 7.5 格/秒，混合编队的质心只会更慢）。
   质心速度 > 8 格/秒会给一条 `note`：通常是部队在两条战线间来回跳，不是真推进。

---

### B. `leadSeconds` —— `feiyu_intent` 的提前量

```js
feiyu_intent({
  player: 3,
  targetKind: 'point', targetX: 120, targetZ: -80,
  leadSeconds: 10,                    // 把上面这个点推到「敌人 10 秒后会在的位置」
  targetPlan: 'Attack', targetRange: 30, targetLeash: 200,
})
```

| 约束 | 值 | 为什么 |
|---|---|---|
| 只对 `targetKind='point'` 有意义 | 其它 kind 给了会告警并忽略 | `enemy_*` 由引擎**每个 pass 重新求解目标**，再叠加提前量就是重复补偿，会指错 |
| 上限 | **60 秒**（超过截断并告警） | 骑兵 7.5 格/秒 × 60 = 450 格，已超过大多数交战纵深；再往前不是预判是许愿 |
| 速度数据最长可接受年龄 | **30 秒**（6 拍没更新） | 那时「敌人朝哪走」已经不配当预判依据 —— 宁可报「过期」，也不拿旧速度下命令 |
| 缺数据时 | **明确告警 + 坐标按原样写入** | 绝不静默生效：静默生效等于把一个编出来的坐标当成推导结果 |

返回体的 `lead` 段保留 `input`（原坐标）/ `derived`（推导后）/ `leadSeconds` / `sample`（用的是哪次采样），
复盘就靠这一段分清「谁算错了」和「命令没生效」。

#### 坑：它是「设伏」，不是「追人」

**用 point 目标去追移动中的敌人会震荡。** 实测每 35 秒改一次坐标，
部队 `distHome` 在 40~106 之间来回摆，5 分钟一次都没接上。

原因是结构性的：点目标是一次性坐标，敌人动了你就得重下；而每次重下都要等 5~10 秒才生效 ——
于是你的坐标永远落在它 10 秒前的位置，兵就在两个位置之间来回走。

正确用法：**先决定在哪个点打**（必经之路、隘口、它要去拆的那个伐木场），再用 `leadSeconds`
把那个点推到它 10 秒后会在的**位置**，然后等它来。
⇒ **N 该取「我军赶到那个点的秒数」**（骑兵约 6 格/秒），不是「敌人到达的秒数」。
你比它先到，才叫设伏；你俩同时到，就是遭遇战；它先到，你就是在往枪口上送。

> 需要「追人」的时候不要用点目标 —— 用 `enemy_army` + `Attack`，它每拍自己重解目标
> （见 §4.4 与战法库 `str_076`）。

---

### C. 定时意图（模组侧）—— `ai_stage_*`

一局里「先守到某一刻、到点转攻、再转经济」是一个**计划**，不是三次临时决策。
以前只能让 DSH 在每一个时刻恰好醒着改写文件；现在文件自己带时间线（下面的数字是模拟 tick，
不是「拍」—— 400 sim tick ≈ 开局 50 秒）：

```ini
ai_stage_count=3
ai_stage_1_at=400
ai_stage_1_pose=defense
ai_stage_1_target_kind=hold
ai_stage_2_at=460
ai_stage_2_pose=offense
ai_stage_2_target_kind=enemy_army
ai_stage_3_at=900
ai_stage_3_pose=economy
```

| 键 | 说明 |
|---|---|
| `ai_stage_count` | 段数。上限 **8**（限制的是可复盘性，不是性能：40 段的时间线没人能从日志里 debug） |
| `ai_stage_<n>_at` | 触发时刻，单位是**模拟 tick**（`World_GetGameTicks`，引擎 8 sim tick/秒），和 `apply_at_tick` 同一套。**不是「拍」** —— 1 拍 = 5 秒 ≈ 40 sim tick，所以 `at=400` 大约是开局 50 秒 |
| `ai_stage_<n>_<扁平键去掉 ai_ 前缀>` | 这一段要改哪些扁平键（`pose` / `gather_food` / `target_kind` / `target_plan` / `build_squad` / `ability` …）。它和扁平键**共用同一个解析器**，所以 `ai_stage_2_target_kind` 和 `ai_target_kind` 在语义上不可能各说一套 |

**为什么是模拟 tick 而不是 `_local.tick`**：锁步局里模拟 tick 每台机器相同，所以两台机器
对「现在该是哪一段」的判断一致。`_local.tick` 是**每台机器自己的**，而 1 mod tick ≈ 40 sim tick ——
同一份 `at=400` 在两台机器上会解析成不同时刻，那是「多绕了一步的掉同步」。

日志（一次发射一行，字段可数）：

```
[AI] STAGES enabled: ai_stage_count up to 8, applied at >= ai_stage_N_at (sim tick)
[AI] STAGE p2 stage=2 at=460 applied_at=467 late_by=7 fields=3 ...
[AI] STAGE p2 stage=3 at=900 applied_at=2410 EXPIRED late_by=1510 (applied immediately, NOT dropped) fields=3 ...
```

`late_by` 是「到点时已经晚了多少 sim tick」。超过 **400 sim tick（≈50 秒）**记 `EXPIRED`，
但**照样立即应用**并打日志 —— 过期阶段绝不静默丢弃，因为「没生效」和「晚生效了」在后果上
可能完全不同（比如该守的时候没守，等于白送一波兵）。

#### ⚠️ 这个坑必须记住：发射一次 ≠ 生效一次

`AI_ApplyMultiIntents` 每个 pass 都会先调 `AI_ReloadPlayerIntents()`，
而它**从文件重建整个意图表**。所以「阶段只合并一次就作废」的写法会让效果在 5~10 秒后被文件里的
扁平值覆盖 —— 现象是「切过去一瞬，然后自己跳回来」。

实际做法是两层分开：

- **发射（firing）只发生一次**：`_local.appliedStages[p][n]` 记下「第 n 段已经爆过了」，
  于是日志只打一次、`EXPIRED` 只报一次、重复 pass 不会重复播报。
- **合成（compose）每个 pass 都做**：从「扁平文件 + 所有已发射的阶段」按段序重新合成一份 overlay，
  再合并进这次要应用的意图表。重申一个已经在生效的值，和扁平键每 pass 都重申一次是同一件事。

⇒ 给下一个改这块的人一句话：**别把「已发射」当成「已生效」。**
两者必须分开记，否则一定会看到「切了又跳回来」这种看起来像「阶段没实现」的现象。

> **现状**：`feiyu_intent` 工具**不带** stage 参数（它只写扁平键），排时间线要手写进
> `strategy_pN.txt`。这是刻意的 —— 时间线是「一次性计划」，不适合被工具每轮重写。
> 顺带一个可验证的推论：`NET` 意图**不带时间线**（线格式里没有 stage 字段），
> 因为阶段在广播**之前**就折进了扁平值 —— 对端收到的是合成后的结果。
>
> ⚠️ **手写的这些键以前会被 `feiyu_intent` 抹掉**：它是整文件覆盖，只拼「注释 + 白名单字段」。
> 2026-12-01 起写盘前会先读现有文件，把**不属于白名单**的行原样接在正文后面 ——
> `ai_stage_*`、`ai_scan_every` / `ai_apply_every` / `ai_econ_every`
> 和使用者自己的 `#` 注释都在保留之列，保留的键名会出现在返回体的 `preserved` 里。
> 白名单**内**的扁平键（`ai_pose` / `ai_gather_*` / `ai_target_*` / `ai_build_*` / `ai_ability`）
> 仍然是「这次传什么就有什么」：没传的会被清掉，模组按整份文件重建意图表，缺的键回落到出厂值。
>
> **`apply_at_tick` 已经不在「外来户」这一列了**（2026-12-01 移进白名单，工具自己写）：
> 它是多人掉同步的最后一个已知真因 —— 意图应用原先挂在各自的 `_local.tick` 上，
> 实测同一个 `simtick=560` 上对端应用的是 `economy|none`、本机是 `point|300|200|Move`，
> 然后锁步分叉（`C06T09R09X-01`）。现在每次调用都会写锚点：
> 默认 state.txt 的 `simtick` + 80 simtick（= 10 秒，推导见插件 `APPLY_AT_LEAD_SIMTICK` 的注释），
> 给了 `leadSeconds` 就按 ×8 换算（引擎 8 simtick/秒），上限 60 秒 = +480。
> 读不到 `simtick=`（老版本模组 / 这一局还没写出第一拍）时工具**不写**这个字段，
> 并在 `warnings` 里明说「多人局可能因此不同步」—— 绝不静默跳过。
> 那种情况下它把你手写的那一行原样保留（调用方会把它从 `knownKeys` 白名单里去掉）；
> 读得到 `simtick` 时你手写的那一行会被**替换**，否则文件里会出现两个同名键。

---

### 两个分叉源（多人局为什么只能靠广播）

锁步模拟里，只要两台机器对同一帧做了不同的输入就会掉同步。历史上指挥 AI 有两条会跨越机器边界的路径，
**两条都出过事**（① 已于 2026-12-01 整条移除，留着是为了记住教训）：

| # | 分叉源 | 为什么会分叉 | 现状 |
|---|---|---|---|
| ① | 逐编队下令的 `LocalCommand_*` | 只改**本机**模拟，对端什么也没收到 | **这条路已经不存在了**：模组 v16 摘掉 ORDER CHANNEL、插件侧工具也删了（见 §4.1）。当时是靠模组在多人局整段跳过 orders 文件挡住的（日志 `ORDERS disabled: multiplayer`，2026-11-30 实测掉同步） |
| ② | 广播载荷字段不全 | 原来只有 5 个字段（idx / gather / pose / weight / targetKind）⇒ `targetX/Z`、`build_*`、`ability` 从不过线 ⇒ 发送端军队出发、对端目标为空（`AI_ResolveTarget` 的 point 分支开头就是 `if it.targetX == nil or it.targetZ == nil then return nil end`）⇒ **两台机器跑两套不同的 AI** | **v11 修成 12 字段载荷**（idx / gather / pose / weight / targetKind / targetX / targetZ / targetPlan / targetLeash / targetRange / build / abilities）。载荷内部标记是 `PAYLOAD v2`；`AI_MOD_VERSION = "11"` 是模组版本号 |

① 当时靠的护栏是「明确拒绝」，② 的修法是「把话说完」。两条指向同一条纪律：
**跨机的东西要么全过线，要么明确拒绝 —— 半过线是最坏的一种。**
（② 尤其阴险：它不报错、不打印，只是两台机器各自打自己的仗，看起来像「AI 有点笨」。）

---

### 附带结论：判断打得好不好，别用 `attacked`

`CF` 行里的 `attacked` / `fired` 遍历的是**当前存活的**军事编队（`AISquad_HasBeenAttacked(sq, 30)`），
所以 `attacked=0` 有**两种完全相反**的含义：真的没接战，或者**正在被歼灭**
（被打死的编队已经不在列表里，没法报告「被攻击过」）。详见 `knowledge/engine.json` 的 `eng_211`。

⇒ 可靠的战斗判据要**三个量同向**：

```
CF 的 mil=     我方编队数
面板 hp=       我方总血量
army pN n=     敌军数量
```

| 现象 | 含义 |
|---|---|
| 我方 `mil` + `hp` 双降、敌军 `n` 上升 | 正在被歼灭 |
| 敌军 `n` 下降、我方稳定 | 我们在赢 |
| 三者都不动 | 真的没接战（这时才该去查命令通道） |

---

## 5. 自动化的两件事

### 对局开始自动唤醒
插件轮询 `feiyu_wake.txt`（模组在 tick=4 写出），发现 `status=starting` 就把开局消息投进
**设置页勾选的会话**（折叠列表 + 支持手填会话 ID）。一个都不勾则回退到「最近调用过本插件工具的会话」。

用 Node 原生 `setInterval`，**不用 `ctx.setInterval`**：后者是 timer 服务的 mixin，
在 `apply` 阶段访问未 inject 的服务属性会抛 `cannot get property "setInterval" without inject`，
导致 dsh 整个进程 `fatal load failure` 退出。

### 一局结束自动归档战报
每 5 秒读一次 `state.txt`。`matchOver` 从 `unknown` 变成胜负的瞬间：

```
<reportsDir>/<matchId>/match.json        含结果、时间、游戏目录、最终快照
<reportsDir>/<matchId>/final-state.txt   最终战况原文
```

换局判定：`tick` 回落到 ≤2，或 `matchOver` 从「已结束」回到「进行中」。
战报只是**原始素材**，提炼成战法仍然交给 AI——插件不替 AI 做判断。

三条容易踩的细节（2026-12-01 修）：

- **守卫只看 `matchOver`，不看 `curMatch`。** 原来写的是 `curMatch !== null && over !== 'unknown'`，
  而 `curMatch` 只在「第一次读到 `matchOver=unknown`」时创建 —— 于是「插件在对局最后一分钟才
  加载」或「第一次读到的 `state.txt` 就已经写着结果」这两类场景**一次都不落盘，也没有任何提示**。
  现在 `matchId` 用 `curMatch?.id ?? 'm' + Date.now()` 兜底。
- **同一份终局不重复归档。** `state.txt` 里的 `matchOver=lose` 会一直留着到下一局开始，
  所以落盘后记一个 `lastArchived`，换局时清掉；否则每 15 秒稳定判据都会再落一个新目录。
- **不完整的那份 `state.txt` 不归档。** 半截文件里 `matchOver=` 可能还没写出来（会被读成
  `unknown` → 假换局），而 `final-state.txt` 会把当前正文当终局快照存下来 —— 那就是一份截断的战报。
  读不完整就跳过这一拍，并 `console.warn` 一次（不是每 5 秒刷一行）。
  换局时若有 `pending`（已分胜负、只差稳定 15 秒）被丢弃，也会 `console.warn` 说明是哪一份。

---

## 6. 已证死的做法（不要再试）

| 做法 | 结果 |
|---|---|
| `Command_PlayerBroadcastMessage` + `GE_BroadcastMessage` 想跨机传意图 | 8 种变体全部失败：`ok=true` 但没有任何机器收到事件。引擎只把该事件派发给内置模式 |
| 照抄 `chart_a_course` 的 `Network_RegisterEvent/Network_CallEvent` | 注册成功、调用 ok，两端都收不到 |
| 给 `Command_PlayerBroadcastMessage` 传数字 PlayerID | 明确报 `type expected=Player*, received=number` —— 要的是玩家对象 |
| 让客户端也应用意图 | `AIPlayer_GetLocalFromPlayer` 返回 nil，拿不到句柄 |
| 用 `Rule_AddInterval` 的真实时间做对齐 | 两台机器到达同一墙钟时刻时处于**不同模拟 tick**，必然分叉 |
| 用 `LocalCommand_*` 逐编队下令，想绕开 AI 自己的 `Encounter` | `Encounter` 钉住时完全无效（`distHome` 31→23、23→33→32，`AIPlayer_RemoveSquadHomebase` 只是 `pcall=true ret=nil`）；没有 `Encounter` 时才动（17→41→79）⇒ **整条通道 2026-12-01 移除**，见 §4.1 |
| 在 `aiDrive` 分支里做意图应用 | `aiDrive` 来自大厅模式选项（**主机侧数据**），客户端读成 false，整段被跳过 |
| 把新功能挂在 `AIAssistant_Tick` 的 LEGACY 段 | 那段前面有两个 `return`，AI-driven 模式（每个真实对局）一次都不执行。实测：逐编队下令的文件写出来了但模组从不读，且**无任何报错** |
| 用周期性注册表做权限判据 | 注册表没跑就恒为空，于是每条合法命令都被判 `unknown unit id` —— 看起来像「引擎不允许」 |
| `target_kind=none` 想让部队「在家防守」 | 没有攻击任务时 AI 会把部队当仪仗队囤着，`attacked=0 fired=0`。守势也要挂目标（`enemy_army` + `Defend` 计划） |

## 6.1 关于「自检」这条纪律

上表里最后四条有个共同形状：**代码在、语法过、日志没报错，但功能在真实场景里一次都没执行。**

这类 bug 靠读代码找不出来，靠单元测试也测不出来（它们依赖「哪条路径在跑」）。
唯一可靠的对付方式是让系统自己说：

- 模组每拍做一次 `selfcheck=`（见 4.2）
- 每层都要有「我到了」的日志：解析到了 / 函数被调到了 / 引擎接受了（`pushed=true`） /
  行为真的变了。**缺任何一层，失败原因就分不清**
- 判据永远优先 `scarlog`，不要用「感觉兵动了」

> 这条是拿十几个 bug 换来的：每一次「它明明写好了」的背后，都是一条没人走到的分支。


### 保留但不再依赖

- `World_GetGameTicks()`：**已实测确认**是同步的模拟 tick（暂停时两端同为 2520）。
  模组侧的 `apply_at_tick` 门控用的是它的包装 `AI_SimTick()`（同一套量纲）。
- 意图文件里的 `apply_at_tick`：**不再是「保留但不用」** —— 2026-12-01 起它是多人局同步的锚点
  （门控 `AI_SimTick() >= apply_at_tick`），插件每次写意图都会带上它。
  详见 §4.4 与插件里的 `APPLY_AT_LEAD_SIMTICK`。

---

## 7. 目录检测

按可靠性依次探测：

1. 注册表 `HKCU\...\User Shell Folders\Personal` —— **最准**，含用户把「文档」重定向到别的盘的情况
2. `%USERPROFILE%\OneDrive\Documents\My Games\Age of Empires IV`
3. `%USERPROFILE%\<任意 OneDrive*>\Documents\My Games\Age of Empires IV`
4. `%USERPROFILE%\Documents\My Games\Age of Empires IV`

判据优先看哪个目录里有 `state.txt`（真跑过对局），否则看目录是否存在。

**绝不写死作者本人的路径**——那会让别人装上后「一切正常但读不到文件」。

设置页三项留空即用上述检测/默认值；`浏览…` 调 `directoryPicker.pick()`，
`验证` 调 `directoryPicker.list()` 检查目录里有没有 `state.txt`。

---

## 8. 配置字段

| 字段 | 默认 | 说明 |
|---|---|---|
| `gameDir` | `''` | 留空 = 自动检测 |
| `reportsDir` | `''` | 留空 = `<gameDir>/feiyu-reports` |
| `doctrineLibPath` | `''` | 留空 = `<gameDir>/feiyu-strategy.json` |
| `maxStrategyLessons` | 60 | 战法库容量安全阀（满了应调高，不要删战法） |
| `autoCurate` | `true` | 一局结束自动归档战报 |
| `maxDrivenAI` | 4 | 多 AI 同时接管的上限 |
| `warPaceSec` / `devPaceSec` / `auditPaceSec` | 10 / 20 / 60 | 三席出提案的节拍 |
| `wakePollSec` | 15 | 监听开局的轮询间隔，0 = 关闭 |
| `wakeSessions` | `[]` | 开局时要唤醒的会话；空 = 回退到最近调用过本插件工具的会话 |

只有 `volatile` 字段会出现在设置页。

---

## 8.1 战法库的保险箱

战法库是**使用者的个人资产**，所以每一次写它之前都会先备份：

```
feiyu-strategy.json              主库（插件读这个）
feiyu-strategy.backup.json       滚动镜像 —— 永远保存「最后一次写之前」的样子
feiyu-strategy.history/          时间戳快照，保留最近 20 份
  20261130-184014.json
  ...
```

**这两个备份文件永远不参与检索** —— 插件不会拿它们当战法库用，它们只是躺在那里。

**为什么在写之前备份**：备份的用途是「我把库改坏了 / 退错了条目」。那种时候你需要的是
**改之前**那份。所以 `.backup.json` 永远是一份「已知良好」的状态 —— 主库哪怕是坏 JSON，
备份也仍然能直接拿去覆盖回去。

**内容没变就不写**（和滚动镜像比对），所以不会被每局一份的重复快照塞满。

查看与恢复：

```js
feiyu_prune({ listBackups: true })                        // 有哪些备份
feiyu_prune({ restore: 'backup' })                        // 只算不做（dryRun）
feiyu_prune({ restore: 'backup', dryRun: false })          // 真的恢复
feiyu_prune({ restore: '20261130-184014', dryRun: false }) // 恢复到某个历史快照
```

**恢复本身也可逆**：覆盖主库之前会先把当前状态也备份一次，所以恢复错了还能再回去。

---

## 9. 验收记录（哪些是真机验过的）

**这张表为什么必要**：本项目的失败模式几乎都是同一个形状 ——
**代码在、语法过、日志没报错，但真实场景里一次都没执行。**
所以「已实现」和「已验证」是两件完全不同的事，必须分开记。

### 9.1 已真机验证

| 能力 | 验法与证据 | 日期 |
|---|---|---|
| `-dev` 的必要性 | 无参数跑 90 秒零输出 vs 有参数 5 秒内出 `state.txt` | 11-30 |
| 意图注入 | scarlog `MI APPLIED ... gatherOk=true poseOk=true` | 11-30 |
| **14 类建造旋钮** | `BUILDPROBE <类> push=true` 逐类确认引擎接受 | 11-30 |
| **能力开关双注册表** | `ABILITY p2 resolved via AIAbilityBag: market_trading` + `monk_conversion ok=true` | 11-30 |
| **逐编队下令**（已于 2026-12-01 移除，§4.1） | 当时验的是执行层：`ORDER lease id=...` + `ORDER mil stop/move id=... ok=true`，attackmove/attackpos/hold/retreat/stance 于 12-01 真机验过执行与方向。**但它压不过 AI 自己的 `Encounter`，所以「能执行」不等于「有用」** | 11-30 |
| ~~通配符 `squads:['*']`~~ **随通道移除** | `ORDER wildcard mil * stop -> expanded=1 skipped=23`。它曾是「枚举不到 id」时的活路，现在通道没了 | 11-30 |
| **`enemy_*` 不自指** | `TGT p2/p3 at=-180,0`（都指向真敌人）；源码改用 `it.p` | 11-30 |
| 遗留实验退役 | `[AI] EM t=` 零命中 | 11-30 |
| `selfcheck=` | 全程 `ok`；缓存击穿修好后 `matchOver` 能正常翻 | 11-30 |
| 自动归档 | `matchOver` 翻转后 `feiyu-reports/` 多一局 | 11-30 |
| 双面解析 | `commandPlayers:[2,3]` / `isMirrorMatch:true` | 11-30 |
| 跨机广播 | A 机广播、B 机 `NET intent received`、两台锁步零分叉 | 11-30（两台真机） |
| 战法库保险箱 | 写入前生成 `.backup.json` + `history/` | 11-30 |

### 9.2 已知未验证 / 已知不工作

| 项 | 现状 |
|---|---|
| **编队枚举不全** | 一方 84 个兵有时只能稳定枚举出 1 个 id。当时那个通配符 `*` 只是**绕过**它（该通道已移除），根因未查 |
| **人口顶到 200 产兵冻结** | 现象确定，机制未知。**已证伪「村民挤占人口」这个解释** |
| **60 格人口缺口** | 三种口径对不上；缺口是后来才长出来的 ⇒ 疑似观测层共性 |
| ~~`ai_build_player_upgrade` 无效~~ **已查明** | 不是倍数问题，是**类别选错**：它只覆盖 14 个奥斯曼帝王级独特科技（`player_upgrades` 袋全是 `_ott`），对其它文明是空集。兵种等级升级归 `upgrade`(500)。`pushed=true` ≠ 有消费者 |
| **`AI_MapName()`** | 五个候选 API 实测全失败，`map=` 永远是 `?`（已知限制，不是 bug） |
| ~~多机逐编队下令~~ **已作废** | 那条通道 2026-12-01 整条移除（§4.1），「跨机 `orders_p<N>` 没验」这件事也就不需要再验了 |
| A/B 对照工具 | 没做。现在有了 `retired` 机制，可以做「带战法 vs 不带战法」的对照 |

> **写这张表的用意**：新会话或新接手的人不必重验一遍，
> 也不必把「没验过」当成「坏了」——那会浪费一整轮。