# bareloop 内核评测报告

> 目的：用同模型、可自动判定的任务集，定位内核在真实任务上暴露的结构性问题，供后续修复使用。
> 测试对象：`mini/` 内核（bareloop），隔离实例 8790；对照组 MiniMax Code。
> 同模型：两侧均为 `deepseek/deepseek-v4.1-flash`。
> 单任务预算：300 秒墙钟，到点强制 `/api/abort` 并判失败。
> 判定：确定性脚本，不调模型（`eval/tasks.mjs` 的 `grade`）。

---

## 0. 结论摘要

内核对**短任务**是合格的：f2a（改一个判断条件让 6 个测试转绿）22 秒、6 步、0.025 元通过，与对照组同题表现等价。

内核对**长任务**不合格，而且是结构性的、不是模型能力问题：

| 编号 | 问题 | 严重度 | 直接后果 |
|---|---|---|---|
| P0 | 会话 id 毫秒碰撞，并发建会话串档 | 致命 | 数据互相污染，实测 11 条里坏 2 条 |
| P1 | 上下文压缩在实测条件下**从未触发** | 高 | prompt 累计到 131 万 token，成本放大 36 倍 |
| P2 | 只有步数上限，没有墙钟预算 | 高 | 时间完全不可控，1028 秒仍不收尾 |
| P3 | 探索预算被"有落盘算进展"架空 | 高 | 评审类任务 checkpoint 永不触发，一路跑到 46 步 |
| P4 | 重复动作按"参数完全一致"判定 | 中 | 换个行范围再读一次就绕过检测，实测 46 步 0 次重复 |

一句话：**内核缺的不是正确性，是止损**。它不知道什么时候该停。

---

## 1. 口径与边界

- 题目 8 族 11 题，但本次真正两侧都跑过的只有 3 个题型：f2a（小修）、f1b（中等代码评审）、f1a（大代码评审）。
- bareloop 有效 run 9 条，MCode 15 条。样本量不足以做显著性检验，只报方向，不报"显著差异"。
- MCode 侧会话级 token 与成本读不到（`session_messages` 不返回 usage，`usage_get` 只有账号级配额），所以成本对比只有单臂。
- 墙钟口径：等于会话 JSONL 首尾事件时间差，不是进程时长。
- 300 秒规则回灌：早期 3 条 f1a 通过（实际 370/428/1028 秒）已按规则改判失败，原始判定留在记录的 `gradeRaw` 字段。

## 2. 实测数据（bareloop）

| 题 | 步数 | prompt 累计 | 墙钟 | 成本(元) | 结果 |
|---|---|---|---|---|---|
| f2a r1 | 6 | 40,383 | 22s | 0.0248 | 通过 |
| f1b r2 | 8 | 106,073 | 198s | 0.1563 | 通过 |
| f1b r1（首次） | 5 | 46,855 | 164s | 0.1405 | 通过（收尾事件缺失） |
| f1a r5 | 10 | 132,603 | 301s | 0.2430 | 超时 |
| f1a r2 | 14 | 251,114 | 370s | 0.3798 | 超时 |
| f1a r3 | 38 | 952,374 | 428s | 0.3949 | 超时 |
| f1a r4 | 46 | 1,308,061 | 1028s | 0.9019 | 超时 |
| f1b r1（重跑） | 14 | 274,474 | 301s | 0.2576 | 作废（P0） |
| f1a r1 | 14 | 274,474 | 301s | 0.2576 | 作废（P0） |

对照组（同题、同模型）：

| 题 | 通过 | 墙钟 |
|---|---|---|
| f2a | 5/5 | 30–73s |
| f5 | 5/5 | 19–38s |
| f4 | 5/5（按 300 秒口径 4/5） | 68–506s |

## 3. 问题详述

### P0 会话 id 毫秒碰撞（致命，先修）

`mini/session.js:27`

```js
export function newSessionId() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}
```

ID 只有毫秒精度，没有随机后缀，也没有"已存在就重试"的保护。并发建会话时同毫秒直接撞车：

- `f1a r1` 与 `f1b r1` 两条记录拿到同一个 id `2026-12-11T08-19-06-953Z`，工作目录却不同。
- 后果是两条记录读到同一个 JSONL，指标完全一致（274474/21345/0.2576），数据作废。
- 这是**数据损坏级**缺陷：不只是评测，任何并发场景（多标签页、脚本批量建会话）都会让两个会话写进同一个文件。

修法方向：id 加随机后缀或进程内自增；`create()` 落盘前做存在性检查，冲突则重试。

### P1 上下文压缩在实测条件下从未触发

两件事叠加：

1. 阈值被调高 7.5 倍。`mini/settings.js` 默认 `compactTokens: 40000`，评测实例 `.mini/settings.json` 是 `300000`。
2. 实测单步上下文只有 25–50k。f1a r4 的 46 步共 130 万 prompt token，平均每步约 28k，**从未接近 30 万**。

所以整条路径根本没走过压缩：`agent.js:351` 的判断 `estimate(messages) > this.compactTokens` 恒为 false。

更麻烦的是即使触发也压不住：

```js
// agent.js:351
if (!this.compactTried && this.estimate(messages) > this.compactTokens) {
  this.compactTried = true;   // 一轮只折一次
```

`compactTried` 在 `run()` 开头置 false（`agent.js:704`），一轮之内只允许压缩一次。单轮长任务（f1a 就是一轮 46 步）折完一次之后，上下文继续无界增长，再没有第二次机会。

代价是实打实的：f1a r4 的 prompt 累计是 f2a 的 32 倍，成本是 36 倍（0.9019 对 0.0248），而产出并不值这个钱。

修法方向：压缩改为可重复触发（按增长量或按步数周期，而不是一次性开关）；`compactTokens` 回到 4–8 万量级。

### P2 只有步数上限，没有墙钟预算

`agent.js:727`

```js
for (let n = 0; n <= this.maxSteps; n++) {
```

全流程没有任何时间概念。`maxSteps: 50` 意味着只要每步都有"进展"，它可以合法跑到 50 步。f1a r4 跑到 46 步、1028 秒，全程没有任何机制介入——不是它违规，是内核根本没设这条线。

对使用者的直接后果是：无法预估一次任务要等多久，也没法给外部 SLA。本次评测只能靠外层 runner 掐表 + `/api/abort` 补上，这属于外部兜底，不属于内核能力。

修法方向：`run()` 增加墙钟 deadline（可从设置读，例如 `maxWallMs`），到点走收尾轮而不是硬断；收尾时把"做到哪、卡在哪"写进 summary。

### P3 探索预算被"有落盘算进展"架空

`agent.js:58` 与 `agent.js:898`

```js
const PROGRESS_TOOLS = new Set(['write_file', 'edit_file']);
...
const stepProgressed = prepared.some((p) => PROGRESS_TOOLS.has(p.name));
if (stepProgressed) { exploreStreak = 0; ... }
```

`checkpointSteps: 12` 的设计意图是"连续 12 步没有产物就要求给出判断"，24 步强制收尾（`agent.js:920/932`）。

但评审类任务的自然形态就是**边读边写**：读一段、往 review.md 追加一段。任何一次 `write_file`/`edit_file` 都会把 `exploreStreak` 清零。结果 f1a 跑了 46 步，`exploreStreak` 一次都没到 12，checkpoint 和强制收尾**从未触发**。

也就是说这道防线只对"纯读不写"的任务有效，恰好漏掉了最需要它的长任务。

修法方向：进展判定不能只看"有没有写文件"，要看"有没有新信息"——例如连续 N 步没有新的文件/行范围被读到、或产出文件字数不再增长，才算停滞。

### P4 重复动作按"参数完全一致"判定

`agent.js:910`

```js
const sig = p.name + '|' + String(p.raw || '').replace(/\s+/g, ' ').trim();
```

签名是"工具名 + 规范化后的完整参数"。`read_file({path:'a.js', offset:1, limit:100})` 和 `read_file({path:'a.js', offset:101, limit:100})` 是两个不同签名。

实测印证：f1a r4 共 46 步 47 次调用，`repeatCalls: 0`。它没有"原样重复"，但这不代表它没在原地打转——它只是在同一批文件上换着行范围反复读。

`repeatLimit: 3` 这条防线实际上只能抓住最笨的那种循环。

修法方向：签名按工具语义归一（文件读取忽略 offset/limit，只记 path；shell 忽略无害参数），并对同一目标多次调用做累计计数。

### 观察项（证据不足，仅记录）

- `filterMaxCalls: 2`（每轮最多模型层过滤 2 次）+ `grep` 预算 9000 字符：大结果仍会以原文多次进入上下文。是否构成主因，本次样本不足以判断。
- f1b 三次运行有两次未写收尾事件（`no-close`），一次 164 秒其实已经产出合格 review.md。收尾路径的可靠性需要单独排查，但不能确定是内核还是 runner 观测问题。

## 4. 修复优先级与验收标准

| 顺序 | 问题 | 验收标准 |
|---|---|---|
| 1 | P0 id 碰撞 | 并发 8 个会话建 100 轮，id 唯一率 100%，无跨档写入 |
| 2 | P1 压缩不触发 | f1a 类任务单步上下文稳定在 8 万以内，prompt 累计不随步数线性增长 |
| 3 | P2 无墙钟预算 | 任意任务到 `maxWallMs` 后进入收尾轮，交付 summary 而非硬断 |
| 4 | P3 checkpoint 失效 | 边读边写的评审任务也能在 12 步内触发一次判断请求 |
| 5 | P4 重复检测 | 同文件不同行范围的连续读取能被识别为打转 |

验收数据可以直接复用 `eval/`：`node eval/brun.mjs --tasks f1a,f1b,f2a --k 3 --limit 300000`。

## 5. 复现方式

```powershell
# 1. 起隔离实例（.mini 在 eval/srv 下，与真实实例完全隔离）
$env:MINI_PORT='8790'; $env:MINI_MODEL='deepseek/deepseek-v4.1-flash'
Start-Process -FilePath 'node' -ArgumentList '..\..\mini\server.js' -WorkingDirectory 'E:\Desktop\toys\porject-1\eval\srv' -WindowStyle Hidden

# 2. 跑指定题，单 run 300 秒上限
node eval/brun.mjs --tasks f1a,f1b,f2a --k 3 --port 8790 --batch verify --limit 300000

# 3. 结果
# eval/results/verify/runs.jsonl，每行一个 run，含 steps/prompt/cost/wallMs/close/grade
```

判定与题面在 `eval/tasks.mjs`，驱动在 `eval/brun.mjs`，方案原文在 `docs/kernel-eval-plan.md`。

## 6. 本次没测出来的

- f2b、f3a、f3b、f4、f5、f6、f7 在 bareloop 侧没有有效样本（f4/f5/f7 完全没跑，f3 系列被打断）。
- MCode 侧 8 个题型没跑，所以本报告里 MCode 只作为"短任务参照点"，不代表它能全面通过。
- 崩溃恢复、并发多会话隔离质量、长会话跨轮记忆，这三项没有专门题目覆盖。
---

## 7. 修复记录（2026-12-11）

| 条目 | 改了什么 | 位置 | 验收证据 |
|---|---|---|---|
| P0 | `create()` 改用 `wx` 抢位落盘，撞上就加 4 位随机后缀重试（最多 8 次）；`sessionDirName` / `sessionStamp` 接受后缀，产物目录名与笔记本名跟着带后缀；`create()` 自己建 `sessions/` 目录 | `mini/session.js`、`mini/agent.js:71`、`mini/util.js:32` | `eval/logs/check-id-unique.mjs`：8 并发 × 100 轮 = 800 个会话，唯一率 100%，`dup=0 bad=0`，其中 622 个走了后缀重试 |
| P1 | 真因不是 `compactTried`：`foldPoint` 的扫描碰到 `usage` / `summary` 就停，而压缩本身正是往两组之间插这两条事件，所以**折过一次之后永远折不动第二次**。改为跳过不进上下文的事件继续往后集；触发条件改为「超阈值且比上次折叠后又长大 50%」，折完不小一圈就把门槛抬高一半（自适应），固定次数（10）只当保险丝 | `mini/session.js` `foldPoint`、`mini/agent.js` `context()` | 桩模型跑单轮 48 步：折 7 次，估算上下文在 7k–43k token 之间锯齿（峰值远低于 8 万），不再随步数线性涨 |
| P2 | 新增 `maxWallMin`（默认 15 分钟），面板 / `MINI_MAX_WALL_MIN` / README 全接线；到点置 `forceClosing`，这一轮只留 `finish`，通知里分清是墙钟、步数还是探索预算；收尾轮里模型只回正文时直接当结论交差（`goal_done` + `partial`），不再空催两步「去落盘」 | `mini/agent.js` `run()`、`mini/settings.js`、`mini/ui.html` | 桩模型 4 步触发墙钟，最后一次请求的 `tools` 只剩 `finish`，`end.done = true` 并带回 summary |
| P3 | 判断请求改两条线：停滞（连续 N 步无产物）与**周期**（一轮累计 N 步）。后者不受「落盘即清零」影响 | `mini/agent.js` `run()` 收敛账 | 边读边写场景（每步读一段 + 写一段）每 3 步触发一次判断，共 4 次；纯读场景仍由停滞那条先抓 |
| P4 | 签名按工具语义归一：`read_file` / `read_doc` / `read_image` 只记 path，`shell` 归一空白，`grep` / `glob` 记 pattern + path。语义级重复只提醒、不逼停（大文件分段读同一个 path 是正常读法）；只有原文签名重复到 `repeatLimit` 次，才允许回正文交差 | `mini/agent.js` `toolSignature()` | 同一文件换 `offset` 读到第 3 次即被提醒（`repeatLimit=3`，不强制收口），旧实现 46 步 0 次 |

**一处口径修正**：P1 的「修法方向」原文是「压缩改为可重复触发」，但按前缀缓存的账，压缩治不了「每步都在吃新内容」的成本——f1a r4 的 36 倍成本来自步数 × 每步新增内容（P2/P3 的管辖范围），压缩只负责窗口不炸、上下文不随步数线性膨胀。所以这里做的是「该折的时候能折、折得值才折」，而不是「折得更勤」。

**复跑真实评测前**：`eval/srv/.mini/settings.json` 里的 `compactTokens` 仍是 `300000`，那是这次让压缩整条路径空测的设置。要验 P1，先把它改成 `40000`（内核默认值），否则折不出来。

```powershell
node eval\logs\check-id-unique.mjs      # P0，不花钱
node eval\logs\check-converge.mjs       # P1/P2/P3/P4，桩模型，不花钱
```

**没做的**：真实评测没有重跑（调模型要花钱，单条 f1a 可能 5 分钟起）；观察项（`filterMaxCalls=2` + `grep` 9000 字符预算、f1b 的 `no-close`）这次没动。

## 8. 真实评测复跑结果（2026-12-11）

同一模型 `deepseek/deepseek-v4.1-flash`，独立实例（`eval/srv`，`MINI_PORT=8790`），`compactTokens=40000`、`maxSteps=50`、`checkpointSteps=12`、`repeatLimit=3`、`approvalTimeout=120`。

**fix1 批次**（`--limit 300000`，`maxWallMin=15`，即内核墙钟不会先触发）

| 任务 | 步数 | 墙钟 | 花费 | 收尾 | 判分 |
| --- | --- | --- | --- | --- | --- |
| f1a | 9 | 301 s | $0.152 | `timeout`（被 brun 强杀） | 不过 |
| f1b | 10 | 154 s | $0.163 | `done` | **通过**（refs=56 / 全有效 / 8912 字） |
| f2a | 7 | 26 s | $0.029 | `done` | **通过**（6/6 测试） |

**fix2 批次**（`--limit 900000`，`maxWallMin=8`，专测墙钟收尾）

| 任务 | 步数 | 墙钟 | 花费 | 收尾 | 判分 |
| --- | --- | --- | --- | --- | --- |
| f1a | 13 | 521 s | $0.475 | `partial`（内核 8 分钟到点自己收尾） | 不过（`writeCalls=0`，没写 review.md） |

**基线对照**（`b1`，同模型，修复前）：f1a 6 次 **0 通过**（要跑到 370 / 428 / 1028 s 才被强行停）；f1b 4 次 2 通过；f2a 1/1 通过。

结论：

1. 墙钟在真实链路里确认生效——8 分钟到点内核自己收尾交差（`close=partial`，`wallMs=521 s < 900 s`），不再依靠外部 kill。
2. f1b / f2a 修后通过；f1a 仍然不过，但基线 6 次也不过，**不是这次修复引入的退步**。
3. f1a 的真实瓶颈不是收敛机制：单步 28–40 s，300 s 判分上限只够 9–10 步；给到 8 分钟后，模型把 13 步全花在「`src/filter.js` 引用的 `./llm.js` 在夹具里根本不存在、怎么让代码跑起来」这条死路上（`shell=10`、`read_file=3`、`writeCalls=0`），始终没写 review.md。属于夹具与题面难度问题，不是 P0–P4 的管辖范围。
4. 真实链路只覆盖了 P2（墙钟）。P0 / P1 / P3 / P4 在本轮未触发：prompt 峰值约 20k，离 `compactTokens=40000` 还远（压缩没机会折），`repeatCalls=0`（没撞重复上限）。这四条的证据仍是两个确定性脚本。

本轮评测花费合计约 $0.82。
