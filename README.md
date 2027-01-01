# dsh-codexserver-cost-bridge（Codex 费用桥接）

`dsh-codexserver-cost-bridge` 是 DeepSeek Harness（下称 DSH）的插件，由宿主侧模块与一个 web 客户端页签组成。它读取 Codex App Server 插件写入 DSH 会话投影的原生 token 用量，按 `dsh-cost-meter` 的计价配置换算为费用（`dsh-cost-meter` 不可用时使用内置价格快照），并输出到以下位置：

| 输出 | 可见位置 | 统计范围 |
| --- | --- | --- |
| 外部用量快照 `external_usage.json` | dsh-cost-meter 的「设置 → 费用 → 概览 → 外部用量」与「DSH + 外部合计」卡片 | 全局，按本地自然日 |
| 「Codex 用量」会话页签（独立显示；与 `@scales-l/dsh-cost-guard` 同装时自动收起并并入 DSH Cost Guard） | 会话顶部标签栏（标签栏放不下时收在「… → 更多会话视图」菜单中） | 单个对话 |
| `codex` 余额服务商 | dsh-pet 桌宠气泡（今日 / 本月 / 累计三页） | 全局 |
| 步骤级 Codex 用量 `sessions[*].steps` | DSH Cost Radar（`dsh-cost-radar`）的右侧栏双环形图、本轮步骤列表与对话底部「本轮费用」 | 单个对话的当前轮次 |

插件不修改 `dsh-cost-meter`、`dsh-pet` 或 DSH 自身账本，不发起网络请求，也不产生模型调用费用。所有金额均为根据本机配置得到的本地估算值。

> 包名与 GitHub 仓库名为 `dsh-codexserver-cost-bridge`；状态目录 `storages/codex-cost-bridge`、日志前缀 `[codex-cost-bridge]` 与客户端注册 id `codex-cost-bridge-usage` 沿用早期名称，保持不变以免破坏既有数据。

## 背景

当 DSH 会话以 Codex 为模型提供方时，模型调用由 Codex App Server 执行，其 token 用量只写入会话投影（`record.rows.tavloCodex.val.usage`）。DSH 的 `costUsage` 与 `dsh-cost-meter` 的账本对这类调用只记录 DSH 侧调用，Codex 原生消耗几乎为零，由此产生三个问题：

- `dsh-cost-meter` 的会话「费用」与侧栏「今日」不反映 Codex 消耗；
- 无法按日期回看 Codex 的 token 用量与估算费用；
- 当会话模型提供方为 `codex` 时，`dsh-pet` 没有对应的余额服务商，气泡提示「当前服务商暂不支持余额查询」。

本插件利用 DSH 本机数据补齐以上缺口。

## 功能

### 1. 用量采集与增量记账

- 只读 `%DSH_HOME%\storages\session_projcache\sessions\*.json`，解析 `record.rows.tavloCodex.val.usage`（兼容旧版 `["tavloCodex", { ver, seq, val }]` 包装）。
- 读取字段：`consumed.inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens`，以及 `model`、`threadId`、`dshSessionId`、`contextWindow`、`last.*`。
- 每 `intervalSeconds`（默认 15 秒）扫描一次；按文件 mtime 与 size 缓存解析结果，只重新读取发生变化的文件。
- 每个会话保存累计水位。同一线程内只记录新增量（差分），同时计入全局日桶与该会话的日桶。
- 线程变化（`threadId` 变化）或计数较水位回退时，将新线程当前累计全额记一次，并重置水位。
- 按会话事件日志中的 `plugin:tavlo-codex/state-patch` 记录，把每次用量增量归入其后的第一个 `turn/start` / `step/start`，以 DSH 的轮次和步骤编号保存为 `steps`；同一轮次的步骤依次累加，差值按模型与时刻计价。换线程时重新计算该会话的步骤。旧会话在首次读取到日志时补算步骤，之后按日志大小与修改时间增量更新。
- 投影文件持续 7 天不存在时删除该会话水位；已生成的日桶保留。
- `importExisting`（默认 `true`）：首次启用时把投影中已有会话的当前累计记入历史，日期按投影文件最后修改时间（`mtime`）所在的本地日。设为 `false` 时只记录水位，不补记历史。

### 2. 计价

- `dsh-cost-meter` 存在时，调用其 `lib/pricing.js` 与 `lib/exchange-rates.js`，读取其 `ledger.json` 中的 `config`：模型单价、`priceMatch`、`priceOverrides`、峰谷窗口与节假日、显示货币与汇率。
- `dsh-cost-meter` 缺失或无法载入时，使用随插件提供的 `lib/fallback-pricing.js` 与 `lib/fallback-pricing.json` 价格快照完成计价，仍然生成会话日桶、步骤用量与外部用量快照；此时外部用量快照仍写入约定位置，`dsh-cost-meter` 安装后即可读取。
- 每批用量按发生时刻（`atMs`）判定是否处于高峰时段。
- token 口径：`input` 为未缓存输入，`cached` 为缓存读取，`cacheWrite` 为缓存写入，`output` 包含 reasoning；`reasoning` 单列，不重复计价。费用为 `costUsd`（USD，保留 10 位小数）。
- 模型在价格表中不可用时，该批 token 记入 `pending`（保留会话键、模型、日期、发生时刻与 token 数），水位照常前进；价格可用后补记到原日与原会话，且只补记一次。

### 3. 全局外部用量快照

- 写入 `%DSH_HOME%\storages\cost-meter\external_usage.json`，来源名默认 `Codex App Server`（`sourceName`，1–64 字符，保持稳定）。
- 使用 `dsh-cost-meter` 官方支持的外部用量 `days` 结构：每个本地自然日包含 `input`、`output`、`cached`、`cacheWrite`、`reasoning`、`calls`、`costUsd`。不写 `records`。
- `calls` 为观测批次数的近似值：一次轮询发现用量变化并记账记 1 次，不是精确的 API 调用次数。
- 快照中只写入本插件来源；文件中其它来源原样保留并排在前。来源总数超过 8 个时优先保留本来源（官方上限为 8）。
- 写入采用临时文件加 `rename` 的原子替换；用量变化时立即写入，无变化时每 `heartbeatSeconds`（默认 60 秒）刷新一次 `fetchedAt`，避免被判定过期。
- 自有限额：保留最多 1000 个活跃日；快照序列化后不超过 500 KiB（官方上限 512 KiB）。超出时先裁掉本插件最旧的日桶；若其它来源占用空间过大，则从末尾移除外来来源并写入警告日志。
- 不读取、也不写入 `ledger.json` 的账本内容；仅读取其 `config` 用于计价与汇率换算。

### 4. 「Codex 用量」会话页签

- 客户端在 `conversation.view` 插槽注册页签，id 为 `codex-cost-bridge-usage`，`order` 为 101，位于 `dsh-cost-meter` 的「费用」之后。
- 与 `@scales-l/dsh-cost-guard` 同装（guard ≥ 0.1.6、bridge ≥ 1.2.2）：guard 加载时会设置 `window.__DSH_COST_GUARD_ACTIVE__` 并广播 `dsh-cost-guard:ready`。本插件若检测到该标记则不注册此页签；若本插件先注册，收到事件后撤回自己的注册。此时 Codex 用量改在 DSH Cost Guard 的「Codex 原生用量（本对话）」分区查看；未装或未启用 guard 时页签照常显示。
- 页签展示：
  - 标题、当前会话 ID 与手动「刷新」按钮；
  - 本对话的今日、本月、累计三张卡片：估算费用、记账批次、合计 token、未缓存输入、缓存读取、输出；
  - 最近一次模型调用的上下文占用（`latest.total / contextWindow`）及模型名；投影中尚无该快照时给出等待提示；
  - 按本地日期的明细表：日期、批次、未缓存输入、缓存读取、缓存写入、输出、费用；
  - 无归属数据与读取失败时的说明和重试入口。
- 数据来自 `state.json`（v2）中的会话日桶。客户端每 15 秒请求同源接口 `GET /codex-cost-bridge/session?id=<DSH 会话 ID>`（也接受 `session` 参数；ID 长度 1–200，仅允许 `[A-Za-z0-9_.:-]`）。每次请求会触发一次同步；同步失败时返回上一次状态。
- 接口注册在 DSH 的 `webServer`（exact path，`auth: 'required'`），由宿主校验浏览器 Peer 凭据，处理器再次确认 Peer 为本地 owner；非 owner 请求返回 403，未携带凭据的请求由宿主拒绝。仅接受 `GET` 与 `HEAD`，其它方法返回 405；缺失或非法 `id` 返回 400。
- 统计口径：只统计本对话中 Codex App Server 的原生调用。DSH 自身的调用由「费用」页签显示，二者口径分开、互不重复。新批次按投影中的 `dshSessionId`（或投影文件主键）归属到对应会话。仅使用 DSH 自身模型（非 Codex 提供方）的对话不会出现在此页签。
- 历史回填：当状态从 v1 升级到 v2，或某个已导入会话缺少会话日桶时，插件读取 DSH 会话事件日志 `%DSH_HOME%\sessions\<工作区>\<会话 ID>\session.v4.jsonl.zstd`（也支持明文 `.jsonl`），从 `plugin:tavlo-codex/state-patch` 事件的 `usage.consumed` 累计变化还原每批 token 与发生时刻，再按与实时批次相同的计价规则生成该会话的逐日日桶。日志累计总量超过会话水位时截取最新部分；日志不足时把剩余量记到该会话最后更新时间所在的本地日；日志缺失、无法解压或格式不符时整笔记到该日。回填只写会话日桶，不改全局日桶，因此不会在 `dsh-cost-meter` 中重复计费。
- 状态升级：`state.json` v1 会就地升级为 v2，原有水位与全局日桶保留，会话日桶通过上面的日志回填生成，并标记 `backfilled: true` 与 `backfillSource`（`log` 或 `updatedMs`）。

### 5. dsh-pet 适配

- DSH 启动后，插件通过宿主机服务 `petApi7340` 的 `balance.register` 注册 id 为 `codex` 的余额服务商（名称「Codex 用量（本地记账）」）。`dsh-pet` 尚未就绪时每 2 秒重试一次，不阻塞费用同步；可通过 `petBalance: false` 关闭。
- 当 `dsh-pet` 的「服务商」设为跟随（默认）且当前会话使用 codex 时，宠物气泡展示三页本地记账，点击气泡可切换页面：
  - **今日用量**：今日估算费用（按 cost-meter 的显示货币与汇率换算）、今日 token 总量与缓存命中率、今日观测批次；
  - **本月用量**：本月累计费用、token 总量与缓存命中率、有记录的天数与观测批次；
  - **累计用量**：全部历史费用与 token、已记账会话数、有记录的天数。
- 该气泡显示的是**本地估算的 token 消费用量**，不是 OpenAI / Codex 账号的剩余额度，也不是订阅配额。费用只取 `state.json` 中已定价并记账的批次，`pending` 中的未定价批次不计入。若在 `dsh-cost-meter` 中修改了单价、峰谷或汇率，需等 `dsh-pet` 下一次刷新后才会更新（可在 `dsh-pet` 余额设置中手动刷新，或在会话输入 `/balance`）。
- 不影响 `dsh-pet` 的其它服务商；若已有其它插件注册了同名 `codex`，DSH 日志会记录告警。

## 配置

配置写在 `cordis.patch.yml` 的 `config` 中，全部可省略。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `sourceName` | `Codex App Server` | 在 cost-meter「外部用量」中显示的来源名，1–64 字符，作为合并快照时的来源标识，需保持稳定 |
| `intervalSeconds` | `15` | 轮询投影文件的最小间隔（秒，最小 5） |
| `heartbeatSeconds` | `60` | 用量无变化时刷新 `fetchedAt` 的间隔（秒，最小 30） |
| `importExisting` | `true` | 首次启用时是否导入已有 Codex 会话的累计用量 |
| `costMeterDir` | 自动解析 | `dsh-cost-meter` 包目录；默认在当前 profile 的 `node_modules` 下查找 |
| `petBalance` | `true` | 是否向 `dsh-pet` 注册 `codex` 余额服务商；`dsh-pet` 未安装或契约不匹配时静默重试，不影响 cost-meter 同步 |

修改配置后需重启 DSH 或重新安装插件才会生效。

## 安装

前置条件：

- DSH 已安装并启用 `dsh-cost-meter`，其版本包含外部用量功能（本插件在 1.9.143 上验证；`external_usage.json` 结构自 1.9.130 起存在），且 `lib/pricing.js`、`lib/exchange-rates.js` 可被导入；
- 数据来源为 Codex App Server 插件写入的会话投影；
- Node.js ≥ 22（本插件以 ESM 编写）。

安装方式：

1. **npm（推荐）**：包名为 `dsh-codexserver-cost-bridge`（1.4.0）。可在 DSH 的「插件 → 添加插件」中填写 `dsh-codexserver-cost-bridge`，或执行 `npm install dsh-codexserver-cost-bridge`。旧包名 `dsh-cost-bridge` 保留 1.2.1 及以前的历史版本，不再接收 1.3.0 及以后的更新。
2. **GitHub / 本地**：在「插件 → 添加插件」中粘贴仓库地址 `https://github.com/Scales-L/dsh-codexserver-cost-bridge`，或添加本目录 / 分发包 `dsh-codexserver-cost-bridge-1.4.0.zip`（本地路径安装）；也可使用插件管理接口 `install_bundle <本仓库目录>`。
3. 安装后在插件列表确认「Codex 费用桥接」处于运行状态，版本号为 1.4.0。
4. 如页面未出现新页签，刷新 DSH 页面或重启 DSH。

`dsh-pet` 与 `dsh-cost-meter` 均为可选项：`dsh-pet` 适配需要 `dsh-pet` ≥ 0.4.15 且已启用；`dsh-cost-meter` 存在时用于同步其价格配置并读取外部用量快照，缺失时本插件使用内置价格快照继续工作。两者均不是本仓库的组成部分，需单独安装。

## 与其他插件的联动

| 插件 | 关系 | 说明 |
| --- | --- | --- |
| `dsh-cost-meter` | 可选 | 存在时提供计价模块与账本配置；本插件写入其外部用量快照 `external_usage.json`，由它在「概览」中展示「外部用量」与「DSH + 外部合计」。缺失时本插件使用内置价格快照继续计价与记账。不修改其账本与价格文件。 |
| Codex App Server 插件（投影写入方） | 必需，只读 | 本插件只读取该插件写入 `session_projcache` 的 `tavloCodex` 用量。上下文卡片还依赖投影中的 `usage.last` 与 `usage.contextWindow`。不修改其文件，也不调用其接口。 |
| `dsh-pet` | 可选 | 通过 `petApi7340.balance.register` 注册 `codex` 服务商，为跟随模式下的 Codex 会话气泡提供本地记账视图。 |
| `dsh-cost-radar`（DSH Cost Radar，兼容旧名 DSH Cost Guard） | 可选，推荐 | 同装时由 DSH Cost Radar 接管 Codex 用量的展示：本插件检测到 `window.__DSH_COST_GUARD_ACTIVE__`（或收到 `dsh-cost-guard:ready`）后不注册/撤回独立的「Codex 用量」页签，数据仍由本插件采集。DSH Cost Radar 0.11.0 及以上版本会读取本插件提供的步骤级用量，把 Codex 原生调用并入当前轮次的单步环形图、整轮构成、步骤列表与底部「本轮费用」。 |
| DSH 宿主 | 必需 | 使用 `conversation.view` 插槽、`webServer` 路由注册、`connection.requestRejection` 信任校验以及客户端 `slots` 注入；客户端包声明依赖 `@deepseek-ai/dsh-client-ui-conversation`。 |
| 其它上下文或账单类插件（如 `dsh-context`、`billion-context`、独立记账挂件等） | 无直接联动 | 本插件不向它们写入数据，也不调用它们；它们各自的统计范围不受本插件影响。Codex 的原生上下文占用与 token 汇总以 Codex 插件底栏及本插件的「Codex 用量」页签为准。 |

## 存储位置与数据口径

- 状态文件：`%DSH_HOME%\storages\codex-cost-bridge\state.json`
  - `version`：2
  - `sessions`：以投影文件名为主键，每项保存 `threadId`、`dshSessionId`、`model`、token 水位、`imported`、`updatedMs`、`latest`、按本地日期累加的 `days`、按轮次与步骤保存的 `steps`，以及历史回填标记 `backfilled` / `backfillSource`（存在回填时）；`steps` 每项包含 `turn`、`step`、token 分桶、`model`、`atMs`、`costUsd` 与 `rows`
  - `days`：全局按本地日期累加的日桶
  - `pending`：等待定价的批次
- 外部用量快照：`%DSH_HOME%\storages\cost-meter\external_usage.json`，仅含本来源的 `days` 数据及其它来源的原样副本。
- 默认 `DSH_HOME` 为 `%USERPROFILE%\.dsh`；profile 目录取 `DSH_PROFILE_DIR`，未设置时为 `%DSH_HOME%\profiles\desktop`。
- 日界：宿主机本地时区的零点。
- 金额：内部统一以 USD 记账；显示时按 `dsh-cost-meter` 配置的 `currency` 及 `fxRates` / `exchangeRate` 换算。
- `dsh-cost-meter` 的侧栏「今日」与会话「费用」只统计 DSH 自身账本（官方设计）；本插件不会向其中混入外部用量。

## 已知边界

1. **首次导入的日期**：`importExisting: true` 时，已有会话的累计用量写入全局日桶时归入投影文件最后修改时间所在的本地日；「Codex 用量」页签的会话日桶优先按会话事件日志回填到真实发生日，两者在缺少日志时才会一致地落到最后更新日。只统计此后的用量可将 `importExisting` 设为 `false` 后重新初始化。
2. **删除状态文件会导致重复计入**：`state.json` 丢失后，投影中的累计用量会被再次当作新用量导入。需要重置时，请先停用插件，删除 `state.json`，并从 `external_usage.json` 中删除本插件来源（没有其它来源时可直接删除该文件；存在其它来源时编辑 JSON 去掉对应 source 对象并更新 `fetchedAt`）。
3. **历史回填依赖会话日志**：只有本机仍保留该会话的 DSH 事件日志（`session.v4.jsonl.zstd` 或 `.jsonl`）且其中含 Codex `state-patch` 用量记录时，才能按日回填。日志被清理、压缩格式变化或事件结构改变时，该会话历史会整笔记到最后更新时间所在日。日志若以非零累计用量开头，按该条记录的时刻记为线程首批；从零开始增长的正常日志不会重复计数。
4. **未定价模型**：模型不在价格表中（投影缺少模型名时回退为空字符串或上次记录的模型）的批次进入 `pending`，不参与费用合计，直到价格可用。`pending` 上限 5000 条。
5. **统计范围**：只统计 DSH 内以 codex 为提供方、经 Codex App Server 写入投影且累计用量大于零的会话。独立运行的 Codex CLI 或其它客户端不写入该投影，无法统计。
6. **不修改 DSH 原生账本**：会话底栏的 token、上下文占比来自 Codex App Server 插件自身的统计；DSH 账本与 `dsh-cost-meter` 的会话「费用」明细只显示 DSH 自身调用。本插件不伪造这些数据，额外提供会话级「Codex 用量」页签与全局外部用量。
7. **与 `dsh-cost-meter` 的配合**：存在 `dsh-cost-meter` 时会加载其 `lib/pricing.js`、`lib/exchange-rates.js` 等内部模块（非稳定公开 API）并解析其包目录；这些模块的签名或外部用量校验规则变化时，价格与快照格式可能需要同步调整。`dsh-cost-meter` 缺失、无法载入或价格表缺少模型时不阻断记账：可计价部分使用内置价格快照，仍无法定价的批次进入 `pending`，待价格可用后补记。测试以 1.9.143 以及无 `dsh-cost-meter` 环境为准。
8. **对 `dsh-pet` 的依赖**：依赖 `dsh-pet` ≥ 0.4.15 的 `petApi7340` 服务、`balance.register` 接口及 custom 余额节点契约（节点类型、样式与长度白名单）。若接口变化，插件会持续静默重试并在日志中记录，费用同步不受影响。桌宠气泡只在 `dsh-pet` 自己的刷新周期或手动 `/balance` 后更新。
9. **单实例**：同一 `DSH_HOME` 下不应同时运行多个桥接实例。写入是原子的，但未实现跨进程锁。
10. **卸载后的表现**：外部快照中的本来源在 24 小时后被 `dsh-cost-meter` 标记为过期、30 天后忽略；需要立即移除请按第 2 条清理。会话页签与 `dsh-pet` 服务商随插件停用自动消失。
11. **非官方组件**：本插件不是 `dsh-cost-meter` 或 `dsh-pet` 的官方项目；若上游调整内部接口，以本仓库的更新为准。

## 自测

在仓库根目录执行（Node.js ≥ 22）：

```
npm run check
node test/smoke.mjs          # 51 项：解析、导入、差分、换线程、待定价、合并、真实 cost-meter 校验、坏状态保护
node test/pet-smoke.mjs      # 65 项：token 与金额格式化、日/月/累计折叠、币种换算、provider 取数、注册生命周期，以及本机 dsh-pet 真实源码的契约验收
node test/session-smoke.mjs  # 91 项：v1→v2 迁移、会话归属与隔离、换线程、pending 会话键、会话日志回填与幂等、步骤归因与计价、无 cost-meter 回退、HTTP 路由方法/参数/信任校验、注册与客户端静态检查
node test/verify-live.mjs    # 只读实况检查：用本机真实 cost-meter 的解析器验收当前 external_usage.json
```

测试通过 Node 的 `module.registerHooks` 为 `@deepseek-ai/dsh-home-paths`、`@deepseek-ai/dsh-credentials` 提供桩，以便在 DSH 宿主之外加载 `dsh-cost-meter` 的校验模块；插件本体在 DSH 内直接导入，不需要这些桩。`pet-smoke` 在未安装 `dsh-pet` 时跳过真实契约检查；`verify-live` 依赖本机已安装的 `dsh-cost-meter` 与 `external_usage.json`，缺失时报错退出。

## 排错

- 查看状态：`%DSH_HOME%\storages\codex-cost-bridge\state.json`（`sessions` 水位、`days` 日桶、`pending`）；快照：`%DSH_HOME%\storages\cost-meter\external_usage.json`。
- 日志前缀 `[codex-cost-bridge]`：首次同步成功输出 `ready: source=..., today N token(s), X day(s), pending P`；失败按原因输出 `sync skipped: ...`。
- 看不到外部用量：确认 `dsh-cost-meter` 已启用，并在「设置 → 费用 → 概览 → 外部用量」查看；面板已打开时等待下一轮轮询（≤15 秒）或切页后返回。也可运行 `node test/verify-live.mjs` 检查快照是否被接受。
- 没有「Codex 用量」页签：确认插件版本为 1.4.0 且处于运行状态，然后刷新 DSH 页面或重启；若标签栏已放满，页签会收在「…（更多会话视图）」菜单中。若同时安装了 DSH Cost Radar（`dsh-cost-radar`，≥ 0.11.0），独立页签按设计自动收起，请在 DSH Cost Radar 的「Codex 原生用量（本对话）」分区查看。查看 DSH 日志中是否有 `[codex-cost-bridge]` 的警告。
- 页签提示无可归属用量：该对话可能未使用 codex 提供方，或其用量从未写入投影；已导入的 Codex 会话会在升级后自动用会话日志或最后更新时间回填。
- `dsh-pet` 仍提示「当前服务商暂不支持余额查询」：确认 `dsh-pet` ≥ 0.4.15 且已启用，插件配置未关闭 `petBalance`；查看 `%DSH_HOME%\dsh-pet\logs.txt` 中「余额刷新」记录的 provider 与结果（成功时为 `provider=codex（custom）`），并在会话输入 `/balance` 或在其余额设置中手动刷新。
- 宠物气泡与「外部用量」金额不同：宠物只汇总 `state.json` 中已定价的批次，不含 `pending`；两者都使用 `ledger.json` 中的汇率，但宠物显示的是 `dsh-pet` 上次刷新时的快照。
- 费用明显异常：检查 `dsh-cost-meter` 的模型价格、峰谷时段、汇率与匹配设置；缺失价格会进入 `pending`。

## 版本记录

- **1.4.0**：新增步骤级用量归因：从会话事件日志把 Codex 用量增量归入对应的轮次与步骤，并随每次同步写入 `state.json` 的 `sessions[*].steps`。DSH Cost Radar 0.11.0 及以上版本会读取这些步骤，把 Codex 调用并入当前轮次的单步环形图、整轮构成、步骤列表与底部「本轮费用」。同时内置价格快照，在 `dsh-cost-meter` 不可用时仍可完成计价、记账与步骤输出。
- **1.3.0**：包名、GitHub 仓库名与客户端模块 id 更名为 `dsh-codexserver-cost-bridge`，与 `@scales-l/dsh-cost-guard` 的新名称和页签互斥逻辑保持兼容（事件协议名 `dsh-cost-guard:ready` 与 `window.__DSH_COST_GUARD_ACTIVE__` 保持不变）。状态目录 `storages/codex-cost-bridge`、日志前缀、同源接口 `/codex-cost-bridge/session` 与页签注册 id `codex-cost-bridge-usage` 保持不变，升级后原有数据与已保存布局继续可用。
- **1.2.2**：与 `dsh-cost-guard` 0.1.6+ 协作：检测到 guard 已加载时不注册独立的「Codex 用量」页签，或收到 `dsh-cost-guard:ready` 后撤回自己的注册，把 Codex 用量统一并入 DSH Cost Guard；其余采集、计价、外部快照与 dsh-pet 适配逻辑不变。
- **1.2.1**：包名与仓库名调整为 `dsh-cost-bridge`；修复会话用量接口的鉴权注册（改用 `webServer` 的 `auth: 'required'` 注册并校验 owner）；v1→v2 升级时从 DSH 会话事件日志回填按会话、按日的历史 Codex 用量；页签标签改为函数并在标签栏放不下时进入「更多会话视图」溢出菜单。
- **1.2.0**：新增会话「Codex 用量」页签与同源接口；状态升级到 v2（按会话记录日桶，v1 就地迁移）；外部快照结构与 dsh-pet 服务商接口保持不变。
- **1.1.0**：新增 `dsh-pet` 的 `codex` 余额服务商适配。
- **1.0.0**：首次发布，包含投影采集、增量记账、计价与 cost-meter 外部用量快照。

## 许可证

MIT，见 [LICENSE](LICENSE)。
