# 查引擎 API 的第一站（官方 Scar 文档）

> **一句话**：**在写任何探针之前，先来这里查。**
>
> **⚠️ 更正一个说法**：这份文档**不是 2026-12-03 才发现的** —— `engine.json` 的 `eng_061`
> 早在 **2026-11-28** 就记下了「以后查函数签名先看这里，不要靠猜」。
> 真相是：**知识库写了，然后被无视了 5 天**，这 5 天里团队一直在写探针反推签名。
>
> 所以这份文档存在的意义不是「补充知识」，而是**把那条被无视的知识变成一眼就撞上的东西**。

---

## 一、它在哪

```
E:\SteamLibrary\steamapps\common\Age of Empires IV\scardocs\
├── api\Essence_ScarFunctions.api     301 KB   2033 行    ← 主索引，一行一个函数
├── api\Essence_Constants.api          17 KB               ← 常量/枚举
└── html\
    ├── function_list.htm            2407 KB               ← 带分类的全函数列表
    ├── enum_list.htm                 113 KB               ← 枚举值（含下标！）
    ├── scar_overview.htm           3.9 KB
    └── treeview\treecode_nojs.htm   492 KB               ← 分类树
```

**游戏安装目录可能不同**（本机在 `E:\SteamLibrary\steamapps\common\...`），
但 `scardocs\` 一定在游戏的**根目录**下。

**⚠️ 它随游戏版本更新。** 引用时写清版本（`state.txt` 的 `modver=` 不能代替它，
那是模组的版本）。**结论过时了就重读一遍，别照抄旧笔记。**

---

## 二、怎么查（三种查法，按场景选）

### ① 我知道函数名，要签名

```powershell
$doc = "$env:GAME_DIR\scardocs\api\Essence_ScarFunctions.api"
Select-String -Path $doc -Pattern 'AIPlayer_UpdateGathering'
```

格式固定，一行一个：

```
AIPlayer_UpdateGathering( PlayerID pPlayer ) RETURNS:  =>Updates what the skirmish AI is wanting to gather
                          ↑ 参数列表                                ↑ 一句话说明
```

### ② 我想知道某一块有哪些函数

```powershell
# 按前缀分组统计（看引擎分了多少模块）
$lines = (Get-Content $doc) -split "`r?`n"
$lines | Where-Object { $_ -match '^([A-Za-z]+)_' } |
  ForEach-Object { ($_ -split '_')[0] } | Group-Object |
  Sort-Object Count -Descending | Select-Object -First 20
```

实测的分组（**402 个 AI 相关函数**）：

| 模块 | 数量 | 里面有什么 |
|---|---|---|
| `AIEncounter*` | 111 | 军事任务系统（我们只摸到皮毛） |
| `AIProductionScoring*` | 63 | 生产评分函数（**能读「AI 想造什么」**） |
| `AIPlayer*` | 72 | 玩家级控件 |
| `LocalCommand*` | 66 | 单位命令 |
| `AISquad*` | 48 | 单支队伍的战术 |
| `AI*` | 102 | 通用 |

### ③ 我要找「能做某件事」的函数

用 `function_list.htm`（2.4 MB，带分类），或直接 grep 说明文字：

```powershell
# 找所有提到 gather 的函数
Select-String -Path $doc -Pattern 'gather' -CaseSensitive:$false | ForEach-Object { $_.Line.Trim() }
```

---

## 三、文档也会撒谎（**这条比文档本身重要**）

我们已经踩过的三个：

| 文档说 | 实际 |
|---|---|
| `AIPlayer_SetGathererDistributionOverride( PlayerID, Real )` | 第 2 个参数**收表** `{food,wood,gold,stone}`，不是单个 Real |
| `AIPlayer_UpdateGathering( PlayerID )` | 传 **AIPlayer 句柄**也能用（实测 `ok=true`） |
| `Command_PlayerBroadcastMessage( PlayerID, PlayerID, ... )` | 实际要 **`Player*` 对象**，传数字报 `type expected=Player*, received=number` |

**规律：文档给出的类型名不可靠（`PlayerID` / `AIPlayer` / `Real` 混用），但「参数个数」通常是准的。**

### 🔑 所以有一条通用钥匙：**让引擎自己报类型**

参数类型不对时，引擎会把正确答案念出来：

```
Invalid parameter 3 (type expected=Position, received=number)
```

**⇒ 不知道类型时，不要猜、不要穷举值 —— 故意塞一个明显错的类型（`{}` 或 `0`），读 `expected=`。**

这比读文档还准，因为它是**运行时**说的。

---

## 四、已经核实过的几个关键值（省你一次试错）

| 项 | 值 | 来源 |
|---|---|---|
| **`Position` 是什么** | 三字段表 `{x=, y=, z=}` | 官方文档 `Entity_GetPosition`：「a lua table with three entries (x, y, z)」 |
| **`targetFilterFlags` 传什么** | 只打敌团 = **`16`**；敌+中立 = `80`；全选 = `255` | `enum_list.htm:237` → `AIMilitaryEngagementType`，下标在 `attrib\ai\ai_military_engagement_type.rgd` |
| **`AIPlayer_GetBestClumpIdx`** | `( PlayerID, Real minRange, Real maxRange, Real clumpSelectionGlobalBestMinRatio, Integer targetFilterFlags, Integer minNumSquads )` | `.api` 原文，**6 个参数** |
| **`AIPlayer_GetKnownResourceDeposits`** | `( PlayerID, String resourceType, Boolean includeDepleted )` | 同上，3 个 |
| **`AIPlayer_GetDistanceToEnemyTerritory`** | `( PlayerID, Position position )` | 同上，2 个 |
| **`AIPlayer_IsPointThreatened`** | `( PlayerID, Position pos, Boolean filterEnemyBuildings, Real thresholdFitness )` | 同上，4 个 |
| **`AIPlayer_SetAllowResourceGatheringOutsideLeash`** | **文档里没有这条 AIPlayer 版本**，只有 `AIEncounter_EngagementGuidance_...`（2 参）。但二进制里 `AIPlayer_` 那条确实注册着、要 **3 个参数** | arity 检查在取值之前 ⇒ 只证明个数，不证明类型 |

---

## 五、最值得挖的三块（都还没系统用过）

### ① `*_GetStateModel*` —— **读 AI 的内部状态**

```
AIPlayer_GetStateModelBool  / Float / Int / PBG / EntityTarget / AISquadListEntries / TargetListEntries
AISquad_GetStateModel*      22 个
Entity_GetStateModel*       14 个
Player_GetStateModel*       14 个
World_GetStateModel*        14 个
```

**而且有对应的 `*_SetStateModel*` —— 能**写**进去。**

**卡点：需要 `key` 名。** 候选来源：
- `sm_tuning_keys.txt`（69 个调参键）
- 17 个 `default_*_utility` 形式的键
- AI 人格 `.scar` 里 `SetStateModel*` 的调用点

**判据一条**（最小验证）：
```lua
AIPlayer_GetStateModelFloat(aip, "default_production_structure_utility")   -- 应该返回 1000
```
**返回数字 ⇒ 「读 AI 内心」这扇门开了。**

> 这条如果成立，正好治一个老毛病：我们推进去的旋钮（`PushScoreMultiplier` 等）
> **从来没法确认引擎有没有读它** —— state model 能给出回读。

### ② `AIProductionScoring*`（63 个）—— **读「AI 想造什么」**
比如 `AIProductionScoring_UnderCountLimitFromStateModel( aiPlayer, keyMaxAlive )`
——生产评分本来就是**按 state model 的 key** 做的，所以这条路可能比 clump 更早通。

### ③ `AIEncounter*`（111 个）—— **军事任务系统**
我们只用了 `Encounter_Create / AddSquad / Start` 三个。
剩下 108 个里有 `EngagementGuidance_Set*` 一族（交战准则），可能是不用改姿态就能调行为的路子。

---

## 六、五条纪律

1. **先查文档，再写探针。** 探针是最后手段，不是第一手段。
2. **文档的「参数个数」可信，「参数类型」不可信。** 类型用「故意给错让引擎念」的方式拿。
3. **`ok=true` 不等于生效。** 这条已经写进仓库根 README 了，别忘。
4. **文档随游戏版本变。** 结论要带版本，过时了重读。
5. **不要把这份文档复制进仓库** —— 它是发行方的版权内容。**引用路径 + 记结论**就够了。

---

## 七、怎么把新发现记下来

查到有用的东西后，写进 `plugin/knowledge/engine.json`，并且：

```json
{
  "id": "eng_xxx",
  "lesson": "AIPlayer_XXX 的签名是 ...，实测 ...；证据：官方文档 :行号 + 某局日志",
  "confidence": "high | medium | superseded",
  "source": "官方 API 文档 + 实测"
}
```

**证据分级照旧**：`【官方文档】` / `【实测】` / `【代码事实】` / `【推断】` / `【未验】`。
**「文档里有」只是【官方文档】，不等于能调 —— 那个必须实测才能升级。**
