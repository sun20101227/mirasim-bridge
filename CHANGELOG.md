# 变更记录

## 0.11.4 — 2026-12-05

升级说明：沿用原有网页一键升级即可（未新增或重命名 `web/` 前端文件，完全兼容从 `≤ 0.11.0` 直接升级），现有配置与凭证不变。

- **宿主机运维安全与供应链加固**：
  - 关闭 `scripts/panel-host.py` 中容器到宿主机的符号链接与 `..` 路径穿越读文件向量（启用 `O_NOFOLLOW` 与 64 位十六进制密钥校验），加固 Keep-Alive 连接池防止半读污染并兼容 Python 3.8–3.9 的 `socket.timeout`，修复宿主机模式下的 `login/start { renew: true }`。
  - 加固 `scripts/deploy-agent.py` 的旧版回退、失败恢复与备份逻辑，以及 `scripts/install-panel.py` 的原子落盘写入；加固 `scripts/verify-package.py` 的路径规范化与敏感文件拦截校验。
- **Relay 与代理核心加固**：
  - 收紧 `lib/relay.js` 的 `/v2` 路由白名单正则，串行化 `.refresh-lock` 回收与去重异步 `diskCredential()` 读取。
  - 修复 `lib/proxy.js` 中 `waitForSlot` / `readBody` 的中止泄漏与托管多账号关机状态处理，并改进 SSE 与透传链路的 Keep-Alive 连接复用。
- **协议转译、Space 与计量账本修复**：
  - 移除 `sanitizeMessagesRequest` 热路径上的整包 `JSON.stringify`，修复小数与 `vN` 模型版本匹配以及 `tool_use` / `tool_result` 配对与流式参数聚合。
  - 加固 `SpaceGateway` 的缓冲上限、关闭与中止生命周期，阻断 `reasoning` 内容泄漏进 `text_delta`。
  - 修复 `window-keeper.json` 被永久写成 `at: null` 的状态卡死问题、修复 `UsageStore` 的 UTC 午夜跨日偏移与原子 `readDay`，补齐 `sub2api` 分页拉取与原型链键名防护。
- **管理后台与 Web 控制台安全与交互加固**：
  - 面板后端修复 UTF-8 `timingSafeEqual` 与缓存驱逐 DoS，移除响应中的 `credential_file` 路径披露，扩展敏感信息脱敏范围并补齐 OAuth CSRF 与常量时间校验。
  - Web 控制台修复登录失败后的密钥残留、校验重登链接为 HTTPS、对 `#reauth-code` 做输入掩码，修复 `A→B→A` 快速切号竞态，并完善模态窗与键盘无障碍交互（未新增或重命名 `web/` 文件，确保兼容 `≤ 0.11.0` 直接升级）。

## 0.11.3 — 2026-12-05

升级说明：沿用原有网页一键升级即可（完全兼容从 `≤ 0.11.0` 或 `0.11.2` 直接升级），现有配置与凭证不变。

- **转发热路径与生命周期加固**：
  - `lib/proxy.js` 为并发等待队列 `slotWaiters` 增加上限（`Math.max(16, limit * 8)`），突发超载时快速返回 `503` 让 sub2api 及时切号。
  - `createShutdownHandler` 排空在途请求后，在剩余超时预算内（最多 2s）等待 `usageStore.queue` 与失败日志落盘完成，并主动关闭已打开的 `SpaceGateway` WebSocket 及共享 `relay` 空闲 keep-alive socket。
  - `lib/relay.js` 将 `ensureAccess()` 热路径的 `diskCredential()` 改为异步 `fs.promises.stat` / `fs.promises.readFile`，消除云盘/高并发下的事件循环同步阻塞。
  - 将代理响应、错误分类、目录过滤与流式恢复抽为无环模块 `lib/proxy-response.js`（同步更新 `manifest.json` 与 `.dockerignore`），`lib/proxy.js` 瘦身至约 700 行。
- **宿主机后台与发布运维优化**：
  - `scripts/deploy-agent.py` 自动清理失败升级与进程意外中断遗留的 `stage-*` 临时目录；升级成功后默认安全裁剪同仓库更早的悬空旧镜像（严格保留当前 `mirasim-bridge:local`、上一回退点 `previous_tag` 及容器引用镜像，绝不传 `-f`，可用 `prune_old_images: false` 关闭）。
  - `scripts/panel-host.py` 为宿主机到 bridge 容器的 `/__panel/` 调用增加线程安全 HTTP/1.1 Keep-Alive 连接池（每端点最多 4 条、空闲 45s 回收），并在复用空闲连接被对端关闭时透明重连一次，降低多账号轮询的 `TIME_WAIT` 开销。
  - GitHub Actions 工作流（`ci.yml`、`publish.yml`、`remote-deploy.yml`）升级至 Node 24 原生版本（`actions/checkout@v6`、`actions/setup-node@v6`、`docker/*@v4`、`docker/build-push-action@v7`）。

## 0.11.2 — 2026-12-05

升级说明：修复从 `0.11.0` 及更早版本网页一键升级后的宿主机重启兼容性问题，并增强 `snapshot`（记录原容器）失败诊断；请直接升级到 `0.11.2`（跳过 `0.11.1`）。

- **修复旧版宿主机一键升级重启崩溃（关键修复）**：
  - 从 `≤ 0.11.0` 升级时，旧版 `deploy-agent.py` 仅复制 `deploy-agent.py`、`panel-host.py` 与 `web/*`，尚未复制 `manifest.json`。`0.11.1` 的 `scripts/panel-host.py` 在导入时强依赖 `manifest.json` 会触发 `FileNotFoundError` 导致 `mirasim-deploy.service` 重启失败。
  - 现 `scripts/panel-host.py` 在 `manifest.json` 尚未落盘的首跳升级窗口内自动按白名单扩展名扫描 `web/*` 启动并正常提供 `/panel` 服务，并在下次升级或 `install-panel.py` / `enable-remote` 时自然落盘 `manifest.json`。
  - `scripts/deploy-agent.py` 的 `stage_host_files()` 兼容降级/部署不含 `/app/manifest.json` 的旧版镜像；`scripts/install-panel.py` 移除 Python 3.9+ 专属的 `str.removeprefix` 以兼容 Python 3.8。
- **记录原容器（`snapshot`）精准诊断**：
  - 将 `snapshot()` 原本笼统报错为 `操作失败`（`operation_failed`）的 4 类校验拆分出明确错误码与中文排查提示：`no_running_targets`、`nonstandard_image`、`duplicate_compose_project`、`multiple_bridge_containers`，并在 `journalctl` 打印无敏感信息的单行失败摘要（step/target/code/type）。

## 0.11.1 — 2026-12-05

升级说明：沿用原有网页一键升级即可，现有配置与凭证完全兼容；本版同步刷新宿主机管理台并引入 `manifest.json` 统一资源清单，后续新增前端模块可在单次升级中一步生效。

- **安全与合规加固**：
  - 将官方桌面端专有二进制 `cc.wasm` 移出公开仓库、Docker 构建上下文与源码发布包；离线字节级比对改为按需读取 `MIRASIM_OFFICIAL_WASM` 或被 `.gitignore` 忽略的 `private/cc.wasm`，并新增打包与构建上下文防回流门禁。
  - 将重登生成的旧凭证备份 `setting.previous.json` 纳入 `.gitignore` 与源码包黑名单，并改用 `0o600` 原子临时文件写入。
  - 远控升级支持可选独立 HMAC-SHA256 验签（`DEPLOY_COMMAND_HMAC_KEY` / `enable-remote --hmac-key-file`），解耦 Git 分支写入权限与宿主机 root 升级授权（向后兼容旧配置）。
  - 新增 [.github/workflows/ci.yml](.github/workflows/ci.yml)，在 `push` 到 `main` 与 `pull_request` 时自动执行全量 Node/Python 回归、自测、`install.sh` 语法检查与源码包校验。
- **单一清单与宿主机一步升级**：
  - 引入 [manifest.json](manifest.json) 作为唯一真相源，统一驱动 `lib/panel.js`、`scripts/panel-host.py`、`scripts/deploy-agent.py`、`scripts/install-panel.py`、`package.ps1`、`install.sh` 及静态回归门禁（补齐此前漏扫描的 `lib/openai-messages.js`）。
  - `scripts/deploy-agent.py` 的 `stage_host_files()` 改为先提取并严格校验新镜像内的 `/app/manifest.json`（拦截路径穿越），一步完成新增前端资源的暂存、安装与回退。
- **热路径、可靠性与架构继续打磨**：
  - 修复未终止 chunked 超限请求在超过 `replay_buffer_mb` 时持续占满并发名额直到 `requestTimeout` 的问题，现立即暂停读取并返回 `413` + `Connection: close`。
  - `.refresh-lock` 写入持锁 `{ pid, at }`，支持进程异常退出后的 PID 存活性与超时自愈回收，且绝不误抢存活进程持有的 `pendingLock`。
  - 为 `backend=space` 补齐 Node ≥ 22 内置 `WebSocket` 显式校验（覆盖 `SpaceGateway`、`validateConfig`、`doctor` 与 `install.sh`），并顺手补齐 `doctor` 缺失的 `space` 后端分支。
  - 将 `lib/panel.js` 拆分为无环域模块 `lib/panel-{accounts,models,space,login}.js`（登录/导入链路改用异步 `fs.promises`），抽出 `lib/proxy-space.js` 与按需懒加载的 `lib/selftest.js`，消除 `lib -> scripts` 反向依赖并在架构测试中永久锁定；`index.html` 在桥接器与宿主机侧均启用 stat 缓存（保留浏览器 `no-store`）。
  - `readStreamText()` 改用原始 `Buffer` 聚合解码、`compileRe` 正则缓存设 256 条上限、健康巡检中 `refreshMembership` 与 `refreshSpaceCredit` 以及 Space `/v1/limits` 改为并发请求；`web/api.js` 优雅处理反向代理非 JSON `502`/`504` 错误页，`panel-host.py` 上调桥接超时至 55s 并清理重复校验。
- **文档与静态门禁**：
  - 根目录 25 份专项与历史文档收拢进 `docs/`（根目录仅保留 `README.md`、`CHANGELOG.md`、`THIRD-PARTY-NOTICES.md`）并修复全部相对链接；新增 `tests/web-dom-ids.test.js` 与 `tests/hardening.test.js` 锁定前端 DOM ID 唯一性、`$()` 引用、ESM 导入与上述加固行为。

## 0.11.0 — 2026-12-05

升级说明：沿用原有网页一键升级即可，现有配置与凭证完全兼容（宿主机管理台会随升级自动更新为本地 HTTP 直连架构）。

- **控制台界面全面重构（Raycast / macOS 光学精工风）**：
  - 色彩与材质分层：采用深空冷灰 / 冷钛白实底数据画布搭配克制冰蓝强调色，仅在吸顶栏、底部批量操作灵动岛、`⌘K` 命令面板与模态窗使用高折射 Liquid Glass 镜面边缘高光材质；切换深浅色时启用双帧过渡抑制，消除组件闪烁撕裂。
  - 导航与信息架构降噪：左侧紧凑导航轨植入统一 1.5px 线性 SVG 图标集与内嵌当前账号切换器（Account Switcher）；首屏顶部四宫格收敛为单行实时遥测带；全部账号升级为列头像素对齐的舰队表，默认隐藏批量栏、勾选账号后从视口底部升起玻璃灵动操作岛；设置表单全面重构为左右对齐的 Setting Rows，并重绘文件选择、数字输入与下拉箭头等原生控件，补齐等宽字体中文回退链。
  - 移动端与无障碍适配：窄屏下 6 个导航胶囊完整呈现不截断，模型表自动折叠为自适应卡片，模态窗内置顶层错误横幅与单层光学焦点环，通过 WCAG AA 对比度与 `forced-colors` 高对比度校验。
- **修复 3 项管理端并发与读盘缺陷**：
  - 面板调整并发上限时，同时向主账号与配对的 `-codex`（OpenAI 平台）账号同步并发配额，避免配对账号仍按旧并发请求撞上本地闸门返回 `503 over concurrency limit`。
  - `.panel-key` 鉴权引入文件状态（`stat`）缓存，消除每次面板轮询时的双重同步磁盘读取。
  - 配置落盘 `persist()` 与模型系列批量启停 `models/family` 增加按配置文件串行化队列，消除并发操作下的读改写覆盖竞态。
- **全栈架构解耦与热路径打磨**：
  - `mirasim-bridge.js` 拆分为 `lib/{config,log,models,session-backend,clients,sub2api,accounts,proxy,cli}.js` 等无环单向模块（新增静态无环依赖测试守护），`session` 历史后端改为按需懒加载。
  - 控制台前端拆分为浏览器原生 ES Modules（`web/*.js`），消除顶层全局可变状态堆积。
  - 宿主机管理台 `scripts/panel-host.py` 改为通过本地 HTTP（含 `/__panel/_ops` 能力协商）直连运行中的桥接器，淘汰每次操作拉起 `panel-bridge.js` 短进程的模式与双份重复白名单。
  - 进一步优化代理与流式转译热路径，新增 `scripts/benchmark-proxy.js` 多场景可复现基准压测。

## 0.10.0 — 2026-11-29

升级说明：沿用原有网页升级即可，配置无需改动。新配置项 `forward.queue_wait_ms`（默认 2000）与 `constraints.translation_fallbacks`（默认行为不变）都有默认值。网页控制台布局有变化，元素和接口兼容。

- **转发热路径整理**：
  - 用量记录改为后台写入，不再占着并发名额等磁盘——之前磁盘一慢，响应早已发完的请求仍占名额，下一个请求收到 `503 over concurrency limit`。
  - relay 连接池上限从全局 16 提到 512。多账号托管时“账号数 × 并发”超过 16，请求会在本地排队等连接，而响应头超时已经在计时，表现为无缘无故的 `relay response headers timeout`。
  - 凭证文件改为按文件状态（修改时间 / 大小 / inode）缓存，内容变了才重新读取和导入密钥；之前每个请求都同步读一次、解析一次。
  - 转发时把已解析的模型名传给 relay，不再为了选 `x-mirasim-agent` 把整个请求体再 `JSON.parse` 一遍；原始请求体在解析后立即释放，重试改用已清洗的对象重新序列化，大请求最多只保留一份副本。（请求体仍需整体缓冲：签名包含请求体的哈希，无法边收边转。）
  - 本地错误按入口协议返回：`/v1/chat/completions`、`/v1/responses` 返回 OpenAI 格式 `{"error":{message,type,code,param}}`，Messages 仍是 Anthropic 格式。dsh、Codex 现在能读到具体错误原因。
  - `/v1/chat/completions` 的请求体不是合法 JSON 时直接回 400，不再原样转给上游白白消耗一次请求。
  - 新增 `forward.queue_wait_ms`（默认 2000）：并发满时先排队，名额按到达顺序直接交接，等不到再回 503；`0` 保持旧的立即拒绝。
  - 健康检查加防抖：恢复后 10 分钟内又被暂停算一次“反复”，下次恢复前需要保持健康的时间翻倍（最长 30 分钟），连续健康 30 分钟清零；暂停不受影响。解决账号每分钟暂停/恢复一次的抖动。
  - space 后端的本地拒绝（路径不支持、请求体非法、模型不允许）现在计入错误统计和趋势，请求体超限返回 413，与 relay 路径一致。
- **批量管理账号**：「总览 › 全部账号」每行有勾选框和“全选”，选中后可一次性暂停调度、恢复调度、检测，或用“批量设置”改并发、推理档、模型被替换时的处理。批量设置里留空 / “不修改”的项，每个账号保持原值（`settings` 管理端操作现在接受只传部分字段）。批量操作逐个执行，可中途停止、只重试失败的。“模型启停…”可以在选中的所有账号上启用或停用整个系列或单个模型，目录里没有该系列的账号自动跳过；停用前会确认。顺带修复：页面内确认框会被拉伸到整屏高度。
- **控制台界面重做**：去掉英文小标题、导航编号和大段说明；配色改为中性灰；空间余额和个人额度放到总览账号列表下面；账号设置页把常用项放前面，账号方案、旧套餐自动开窗口、最近 GPT 请求收进“更多”；模型单价收进折叠区；未登录时不再显示账号切换和刷新按钮。状态措辞改成直白说法（如“未接管”→“未接入 sub2api”，“个人额度已过期”→“个人额度待更新”）。修正：余额为 0 的空间不再显示“用这个空间付费”按钮（点了也会立刻回落到个人额度）。
- **新增删除空间和转让空间**（网页后台「运行概览 › 空间额度 › 管理空间」）：所有者可以删除空间（必须输入空间名确认；云端空间走 `DELETE …/allocation`，电脑上的空间走 `DELETE …/space`），也可以把空间转让给一个现有成员（对方接受前可撤回）；被转让的账号可以接受或拒绝。路由与请求体照官方客户端 0.0.850，只用 access token。新增管理端操作 `space-members` / `space-delete` / `space-transfer`，宿主机与容器两层白名单都已放行；8787 对外端口仍只转发 `/v2` 读请求。见 [SPACE-CREDIT.md](docs/SPACE-CREDIT.md)。
- **修复账号被反复 PAUSE、客户端报 `No available accounts`**：推理请求遇到上游 `403` 时，旧版不看内容就当成凭证失效，清掉设备票据并冷却 30 秒。这 30 秒里该账号的所有请求和健康探测都报 `Mirasim device ticket cooling down`，于是被 PAUSE；sub2api 在多个账号间换号重试同一条请求，几个账号会同时被锁。现在 403 会先读响应体：只有内容指向票据、token、签名或登录时才作废票据，否则保留票据并返回带上游原因的 503（仍不透传 403）。`401` 和控制路由（`/v1/models` 等）的 403 行为不变。
- 上游 401/403 告警现在附带路径、模型、请求结构摘要、`x-mirasim-error` 和上游错误内容；转发前就失败的请求（例如票据冷却）也会记一行日志。实测上游对「claude agent 但不像 Claude Code 的请求」会回 `403 permission_denied: this client is not supported`，这正是线上 403 的来源。
- **DeepSeek 带 tools 的请求**：2026-11-29 实测（直连 relay，以及官方客户端 0.0.850 自己的 dsh 会话）上游对任何带非空 `tools` 的 deepseek 请求回 `404 model_unavailable`，与 `max_tokens`、推理参数、`client_version`、User-Agent、agent 都无关；不带工具的请求 200，所以 sub2api 账号测试能通而 dsh 不行。桥接器不再对这类 404 做降级重试（三步降级从不碰 tools，只会每个账号多打 3 次上游），而是一次返回，错误信息说明原因，并带 `x-mirasim-bridge-hint: deepseek-tools-unavailable` 响应头。上游恢复后无需改配置。
- 新增 `probe-shape` 诊断命令：用指定账号经运行中的桥接器逐个发 `hi` 变体（加 system / tools / max_tokens / 推理参数 / chat 转译），找出是哪个字段让上游拒绝。不经过 sub2api，不会触发暂停。
- 新增 `constraints.translation_fallbacks`：可逐项开关 0.9.14 引入的转译 404 降级步骤（`adaptive-thinking` / `max-tokens-8192` / `remove-reasoning`）。默认保持全部开启，行为不变；设为 `[]` 时上游 404 原样返回。降级全部失败时，告警日志会列出已尝试的步骤。
- 重构：`handleProxy` 从约 640 行的单函数拆成按阶段命名的步骤函数（路由、请求体清洗、头部、采样重试、转译降级、各类响应），流式错误收尾合并为一处，去掉重复的 credit balance 处理。代理行为不变，全部回归测试通过。
- 文档：README 不再重复版本说明，统一见本文件；已不适用的 `DESIGN.v3.md`、`UPGRADE-0.4.3.md`、`UPGRADE-0.8.0.md`、`UPGRADE-0.8.10.md` 移到 `docs/archive/`。

## 0.9.15 — 2026-11-29

- DeepSeek 转译遇到上游 `404 model_unavailable` 时，优先尝试保留推理配置并降低输出预算。成功响应通过 `X-Mirasim-Bridge-Fallback` 标明应用的步骤。
- Chat Completions 和 Responses 转译共用 SSE 解码与终止检查，修复中文跨分片乱码和断流误报成功。
- 转译路径对无法兑现的会话引用和结构化输出要求返回明确的 400 错误。

## 0.9.14 — 2026-11-29（OpenAI 转译请求遇上游 `404 model_unavailable` 自动参数降级重试）
- **新增转译路径 `404 model_unavailable` 三级自愈降级**：当 `/v1/chat/completions` 或 `/v1/responses` 转译到 Mirasim `/v1/messages` 收到上游 `404 model_unavailable` 时，按顺序尝试：
  1. 若带 `output_config`（非 `off`）且缺 `thinking`，补齐 `thinking: { type: "adaptive" }` 重试；
  2. 若仍 404，移除 `output_config` 与 `thinking` 重试；
  3. 若仍 404 且 `max_tokens > 8192`，将 `max_tokens` 降为 `8192` 重试。
  任一步成功即无缝返回 200，避免 404 透传给 sub2api 触发 30 分钟冷却；每步均记 `WARN` 日志，且在最终 4xx 摘要中补充工具名列表便于继续定位。
- 在 `tests/mirasim-adapters.test.js` 新增 `404 model_unavailable` 自动降级重试端到端回归测试。

## 0.9.13 — 2026-11-29（清理转译路径 OpenAI 请求头、修正 DeepSeek effort 映射与 4xx 结构诊断日志）
- **清理 OpenAI → `/v1/messages` 转译路径的出站请求头**：不再向 Mirasim `/v1/messages` 透传 `dsh`/OpenAI 客户端的 `user-agent`、`openai-*`、`anthropic-beta` 等非必要请求头，统一只发送标准 `content-type`、`anthropic-version`、`accept` 与 `accept-encoding`。
- **按模型族规范 `reasoning_effort` 映射**：`lib/openai-messages.js` 新增 `mapEffortForModel()`，将 `deepseek-*` 的 `reasoning_effort` 规范到 Mirasim 支持的 `off`/`low`/`high`/`max`（如 `medium → low`、`none → off`、`xhigh/ultra → max`），`glm-*`/`kimi-*` 规范到 `low`/`high`/`max`。
- **修复多账号转发日志归属并增强 4xx 诊断摘要**：修正 `handleProxy` 中 `ctx.accountKey` 拼写错误为 `ctx.key`；上游返回 4xx 时在单行 `WARN` 中记录不含提示词的请求结构摘要（`keys`、`stream`、`max_tokens`、`sys`、`msgs`、`tools`、`tool_choice`、`effort`、`in_ua`），方便立刻定位上游拒绝原因。

## 0.9.12 — 2026-11-29（关闭默认本地冷却、放行默认 DeepSeek 模型与修复注册反复停号）
- **默认关闭桥接器本地冷却/退避（`backoff.enabled: false`）**：上游返回 `429`/`529` 或健康探测遇到 `credit_exhausted_shared` 时默认不再把账号锁进本地退避或 3600s 探测冷却（仍对重复告警做 10 分钟日志节流，额度恢复后下一个健康周期立即恢复）；显式开启 `backoff.enabled: true` 时保留原有本地退避与探测冷却，并修正 `Retry-After` 未受 `backoff.max_sec` 封顶的问题。
- **默认清空 `constraints.disabled_models`（`[]`）**：不再默认本地禁用 `deepseek-flash`、`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp`，避免未手动放行的托管账号被桥接器本地 400 拦截。
- **修复 `cmdRegister()` 遇到已删除分组（HTTP 404 `group not found`）时每 5 分钟强行停号的 Bug**：`sub2api.sync_models: false` 时更新既有账号不再先调用 `setSchedulable(false)`；若带 `group_ids` 的 `PUT` 返回 404，自动记录告警并跳过 `group_ids` 保留 sub2api 侧现有分组完成注册更新。
- **补齐转发错误可见性与 `/v1/responses` 转译细节**：为本地 400 与上游 4xx（覆盖 `/v1/messages`、`/v1/responses`、`/v1/chat/completions`）补充单行 `WARN` 日志，兼容无 `/v1` 前缀的入站路径；修复 `lib/openai-messages.js` 中 `pipeMessagesToResponses` 在 `thinking` 块之后 `output_index` 跳号的问题，补发 `response.output_text.done` / `response.function_call_arguments.done` 事件，并对空 `messages` 做兜底。

## 0.9.11 — 2026-11-29（修复 `dsh` / OpenAI 端点调用 DeepSeek 等模型报上游 404）
- **新增 `lib/openai-messages.js` 协议转换层**（对齐 `cpa-plugin-mirasim` 的 `selectWireFormat`）：Mirasim 上游仅在 `/v1/messages` 上路由 `deepseek-*`、`claude-*`、`glm-*`、`kimi-*`。当桥接器在 `/v1/chat/completions` 或 `/v1/responses` 收到这些系列模型时，自动翻译请求到 Mirasim 的 `/v1/messages`（复用完整清洗、采样剥离、CC 注入与 `x-mirasim-agent` 标记），并将流式 SSE / 非流式 JSON 响应（含正文、`reasoning_content`、`tool_calls`/`function_call`、`finish_reason` 与 `usage`）完整转回 OpenAI 格式。
- `gpt-*` 模型保持原生 `/v1/responses` 与 `/v1/chat/completions` 零改动透传。
- 将 `lib/openai-messages.js` 纳入 `.dockerignore`、`install.sh`、`package.ps1`，并在 `tests/mirasim-adapters.test.js` 补齐流式/非流式 + 思维链 + 工具调用端到端回归测试。

## 0.9.10 — 2026-11-28（放开 `/v1/responses` 非 GPT 模型本地拦截）
- 移除 `lib/responses.js` 中 `/v1/responses` 与 `/v1/responses/compact` 对 `gpt-` 前缀的本地硬拦截，允许 `deepseek-flash` 等非 GPT 模型按本地允许策略直接转发至上游。
- `gpt_default_effort` 仅对 `gpt-*` 模型生效，不再误注入到非 GPT 模型的 Responses 请求中。

## 0.9.9 — 2026-11-28（默认关闭通过 sub2api 管理员密钥更新模型列表）
- **新增 `sub2api.sync_models` 开关并默认关闭（`false`）**：`cmdRegister`、`accountHealthTick`、`cmdResume` 默认不再通过 sub2api 管理员密钥调用 `models/sync-upstream` 或 `PUT` 覆写 `credentials.model_mapping`，彻底避免桥接器定期把 sub2api 侧手动配置的模型列表（例如含 DeepSeek 的 OpenAI 账号）覆盖成仅剩 GPT。
- **其余功能保持不变**：账号注册/更新（完整保留已有 `credentials.model_mapping`）、健康探测、自动 `PAUSE` / `RESUME` 调度、个人/空间额度备注同步与并发同步等全部照常工作。
- 更新 `config.example.json`、网页控制台模型目录/Codex 提示文案，以及 `tests/bridge.test.js`、`tests/codex-account.test.js`、`tests/hosted-accounts.test.js` 回归测试。

## 0.9.8 — 2026-11-28（适配按额度计费、个人/空间双账本分离与探测/日志治理）
- **适配 Mirasim 按额度计费，彻底区分「个人额度」与「空间额度」**：
  - `lib/quota.js`：`summarizeLimits()` 支持顶层纯额度结构（`balance`/`remaining`/`budget`/`used`）并输出 `ledger: 'personal'` 与 `personal` 摘要；`quotaNote()` 将 sub2api 账号备注明确拆分为 `【个人额度（Personal · /v1/limits）】`（含具体余额/总额/已用数值）与 `【空间额度（Space · /v2/machines）】` 两段，不再为无到期时间账号写入无意义的过期占位文案。
  - `lib/space-credit.js` / `mirasim-bridge.js` / `lib/panel.js`：新增 `summarizeSpaceLedger()` 与节流的 `refreshSpaceCredit()`，在 `/__status`、账号列表与 sub2api 备注中透出每个账号的空间余额与当前付费方（`space` / `personal`）。
  - `web/index.html` / `web/app.js`：概览拆分为「个人额度（Personal）」与「空间额度（Space）」两张独立卡片并展示具体额度数值；空间卡片支持从空间付费**切回个人额度**（`mode: 'personal'`）；去订阅制告警（移除 `membership_unknown` 误报，新增 `quota_exhausted` 并在空间付费生效时不误报个人耗尽；原套餐到期/自动窗口降级为参考项）。
- **修复健康探测刷屏、404 诊断与多账号日志归属**：
  - `lib/relay.js` / `mirasim-bridge.js`：`needsReauth()` 死凭证账号不再每 30 秒反复探测 `/v1/models`、`/auth/refresh`、`/v1/limits` 和 `/v2/machines`，改为每 30 分钟节流提示并通过 `checkCredentialReload()` 支持磁盘替换 `setting.json` 后自动恢复。
  - `mirasim-bridge.js`：`429 credit_exhausted_shared` 按上游 `retry-after`（钳在 `60s~3600s`）进入 `probeCooldownUntil`，冷却期内不再每 30 秒狂探刷屏；真实请求成功、手动检测、切换空间付费来源或更新凭证时立即清零冷却。
  - `mirasim-bridge.js`：`sub2apiRequest()` 保留并返回服务端 `json.message`；`cmdRegister()` 遇到带 `group_ids` 的 HTTP 404 时直接提示不存在或已删除的分组 ID；所有注册与 `ScheduleState` 的 `PAUSE`/`RESUME` 日志均携带 `[account]` 与 `account_id` 标识；登录失效时跳过 `sync-upstream` 不再误报网络拓扑错误。
- **清理重复测试**：移除 `tests/space-credit.test.js` 中 5 个重复用例，并新增纯额度/双账本备注、reauth 抑制与热恢复、quota 探测冷却、`ScheduleState` 日志标签、404 分组提示及前端按额度告警回归测试。

## 0.9.7 — 2026-11-28（反代与 sub2api 模型目录修复、space 后端完善与重复清理）
- **反代 `GET /v1/models` 自动降级 roster**：relay 后端请求上游 `/v1/models` 遇到 429（如 `credit_exhausted_shared`）或 5xx 时，自动回落到 `/v1/model-roster` 返回标准 `{ object: "list", data: [...] }`（响应头 `x-mirasim-catalog-source: roster`），且不误触全账号退避。修复 `replaceCatalogRows()` 在对象映射形态目录（`{ models: { ... } }`）下残留未过滤项的问题。
- **修复 sub2api 自动模型列表同步不完整**：
  - `syncAccountModels()` 适配原版 sub2api OpenAI（Codex）账号的 `FetchOpenAIAccountModels` 回读语义，并在更新 `model_mapping` 后补触发 `sync-upstream` 刷新 `upstream_model_metadata`；
  - `accountHealthTick()` 在个人共享额度耗尽但 `/v1/model-roster` 可达时仍同步 `model_mapping`（同时保持账号暂停），避免 sub2api 长期回落到内置 12 个默认模型；`cmdServe` 启动初始探测覆盖 `space` 后端；
  - 修正 `config.example.json` 残留的旧版 4 系列 `model_filter`（改为 `""` 与 `DEFAULT_CONFIG` 对齐），清理重复的 `local_only` 配置块。
- **完善 `backend: "space"` 目录与升级链路**：
  - `SpaceGateway.getCatalog()` 合并并发请求至单一 `catalogFlight`，断连（`#onClose`）或发送失败立即 reject，不再卡死 15s 超时；
  - `probeUpstream()` 补齐 `target.space` 分支；`handleSpaceProxy` 的 `GET /v1/models` 统一走 `catalogRows()` 并在实时拉取失败时依次降级缓存目录与 roster；
  - `lib/panel.js` 放通 `space` 后端通过面板门禁、`space-credit`/`space-pool` 及 `catalogRowsFor()`，补齐 `[1m]` 后缀启停/测试与 `quota_factor`/`auto_compact_ratio`/`adaptive` 字段；`web/app.js` 在重试成功时清除模型卡片旧错误横幅；
  - `scripts/deploy-agent.py` 的 `READY_JS` 识别 `backend: "space"` 配合 `/__status` 的 `space` 状态段，避免 `space` 容器升级必触发回滚。
- **清理重复代码/文档与加固门禁**：清理 `lib/space-gateway.js`、`mirasim-bridge.js`、`tests/space-backend.test.js`、`README.md`、`CHANGELOG.md`、`.gitignore` 中历史重复落盘块，并将 `lib/space-*.js` 纳入 `tests/no-duplicate-definitions.test.js`。

## 0.9.6 — 2026-11-01（空间会话复用）
- 修正文档中「tools 完全不可用」的说法：`prompt` 帧确实没有 `tools` 字段，但网关有独立的 MCP 通道——`saveMcp` 可给空间注册 MCP server（实测注册 `filesystem` 后 `servers` 立即出现、`removeMcp` 后回到空），工具能力由此获得。桥接器不自动注册：那会改动空间持久状态，多调用方场景也无法决定装什么。见 [空间后端](docs/SPACE-BACKEND.md)。
- **新增 `space.session_reuse`（默认 false）**：开启后复用上一个回合的 `sessionKey`，只付一次约 19k tokens 的 agent 基线。代价是上下文跨请求累积，只在「每个请求都是同一个人」的单用户部署里开启。
- 安全阀：`effectiveConcurrency(cfg) > 1` 时自动退回 `sessionKey: null`。host 按 sessionKey 广播 patch 帧且不带 clientRef，两个并发回合共用一个会话会互相收到对方文本（实测出现过 `"AB"+"CD"` 混流），所以复用与并发互斥。
- 新增回归 2 项：开关语义、并发时自动退回、非法值校验、记忆只在开启时生效。

## 0.9.5 — 2026-11-01（空间后端：用空间额度跑 Claude）

- **新增 `backend: "space"`**：把 Anthropic `/v1/messages` 翻译成**云空间里的一次 agent 回合**，费用从空间额度扣。这是继 `session`、`relay` 之后的第三个后端，配置见 `space: { node_id, gateway_url, workdir, turn_timeout_ms }`。详见 [空间后端](docs/SPACE-BACKEND.md)。
- **通道不是 HTTP**：`POST /v2/gateway/session` 换短期 JWT → 连 `wss://relay.mirasim.ai/v2/gateway/ws` → 首帧 `gatewayAuth` → 发 `prompt` 帧 → 收 `appendText` / `phase:done`。实测一次 `claude-opus-5-5` 回合后空间 `used` 上涨、个人 `/v1/limits` 同分钟一个数没动；单次扣费**不可精确预测**（5 个 haiku 回合最终只落 8 点，分两批、间隔 45 秒）。
- **语义差别如实暴露，不假装等价**：这是 agent 回合，调用方的 `tools` / `tool_choice` 被丢弃、永不返回 `tool_use`、`stop_reason` 恒为 `end_turn`；每次请求开新 `sessionKey` 并把历史拍平成 prompt，因此**每次约 19–20k tokens 的 agent 基线**计入 input。被丢弃的字段写进响应头 `X-Mirasim-Dropped`，不静默消失。靠 `tool_use` 驱动的客户端走此后端会退化。
- 接口：`POST /v1/messages`（支持流式）、`POST /v1/messages/count_tokens`（**本地估算**，不真发回合）、`GET /v1/models`（网关 catalog）、`GET /v1/limits`（`{personal, space}` 双段，失败给 null 不编造）。其余路径 400。
- 错误映射：空间回 422（模型不支持）→ **400**，不伪装成上游故障，避免 sub2api 把账号判成不健康。`error` 帧与 `session.patch.set.error` 两条路径统一走 `spaceError()` 提取状态码。
- 模型名不做本地映射：客户端发 `claude-opus-5-5`，空间自己规范化成 `claude-opus-5-5[1m]`；响应的 `model` 用服务端回帧值。
- 新增 `space.max_concurrency`（默认 1，范围 1–16）：space 回合**在协议层无法取消**，被放弃的请求仍会跑完并扣额度，所以用拒绝任务来兜底。`effectiveConcurrency()` 取它与 `forward.max_concurrency` 的较小值；relay 后端不受影响。
- 并发必须自限（`queued` 字段实测不可靠）；`sessionKey` 不可复用（`patch` 帧按会话广播、不带 clientRef，复用会混流）。计费落账有 15–60 秒延迟且可能分批，桥接器只报原始快照。
- 实测不可用的路径已记入文档：`credit/keys` → `403 trial_space`（体验空间不能建密钥）、`/v2/gateway/model/v1/messages` → `401 turn capability missing`、`turn-capability` → `401 machine-auth: key`（需云实例私钥）、`spaceCreditOnly` 被拒、`gatewayModelRoster` 会断连。
- **客户端断开时向空间发 `stop`**：`stop` 帧带 `taskId` 能真正中断生成，但 host 之后不发终态帧（回合悬挂）。所以 abort 路径先发 stop 拿它的副作用（停止生成、少扣 token），再本地立即 settled，不等永远不来的 ack。为此新增记录 `accepted` 帧里的 `taskId`——不带它 stop 会打中该会话上正在跑的任何任务，这是协议文档警告的竞态。新增回归 1 项。
- **真实端到端已验收**（2026-11-01，space-316be）：`GET /v1/models` 200/15 个模型；`GET /v1/limits` 200（personal + space `bal=1057 payer=space`）；`POST /v1/messages/count_tokens` 200/19003（本地估算，不烧额度）；`POST /v1/messages` 流式与非线性均 200，文本 `E2E_LIVE_OK` / `NONSTREAM_OK`，`model` 为服务端回的 `claude-opus-5-5[1m]`；SSE 事件序完整，首事件 2175ms。同轮空间账本 `balance 1057→1047`、`used 193→203`，`payer` 保持 `space`。
- 验证：**315 项 Node 回归**（新增 `tests/space-backend.test.js` 39 项：假 WS 帧序列、断线、超时、catalog 无 reqId 回显、JWT 到期重签、422 透传、SSE 事件序、流式开流时机、合并字节等价、`toUsage` 口径、用量落账）。

## 未发布 — 2026-11-01（wire format 对齐验证）
- 把官方桌面客户端的签名内核（`cc_sign` / `cc_seal` / `cc_canonical` 的 wasm）原样存入 `lib/vendor/cc.wasm`，新增 `tests/official-wire-format.test.js` 用它做标准答案：canonical 字符串、加密信封、Ed25519 签名三项**逐字节比对通过**，信封内外 header 划分与官方 `RSi`/`Brc` 规则一致。
- 新增 [WIRE-FORMAT.md](docs/WIRE-FORMAT.md) 记录比对了什么、怎么复现，以及仍未解决的部分：relay 对推理请求仍返回 `401 device_signature (missing_headers)`。已排除 deviceId、credential 来源、5 个客户端版本、call id 位置、meta 补全、改用官方 wasm 签名/封印、以及桌面端实时凭证等因素。
- 历史流量（`~/.mirasim/traffic/`）显示 claude 请求曾成功 2328 次，最后一次成功为 2026-10-05，之后全部失败——上游行为变化，非本地回归。
- 验证：273 项 Node 回归（新增 4 项）、66 项 Python、68 项自测、打包 114 文件含 wasm。

## 0.9.4 — 2026-11-01（空间额度可选、客户端签名对齐）
- **`/v2` 请求改为与官方客户端完全一致**：只发 `authorization: Bearer <access token>`，不再带 `x-mirasim-*` 签名头。官方实现 `server-main.cjs` 的 `ugn()` 就是这么调的；之前多发的签名头上游虽然接受，但不是它该看到的东西。真实浏览器 + 真实上游验证通过。
- **网页端可选择用哪个空间的额度**：「运行概览」新增**空间额度**卡片，列出每个空间/机器、余额、当前付费来源，余额非零的空间带「用这个空间的额度」按钮。点击即 `PUT /v2/machines/<node>/credit/mode`，成功后回读账本刷新显示。
- 新增 `space-pool` 管理操作（写），必须带 `confirm: true`；`panel-host.py` 里只进 `OPERATIONS` 不进 `READ_OPERATIONS`，会参与升级/OAuth 互斥。
- `RelayClient` 现在只放行 `/v2` 的两个写路由（`mode`、`prefer`）；`transfers`、`caps` 等仍然拒绝——它们直接转移余额。
- 空间列表一次性返回每个节点的余额（并行读取）；单个节点读失败时该行标 `balance: null` + 原因，不影响其他行。
- 顺手清掉三处既有重复：`web/app.js` 里重复的 `check-reauth` 监听器、`spaceCard()` 调用与刷新按钮绑定，以及 `web/index.html` 里重复的空间额度卡片（编辑工具反复落盘导致，均已被 `no-duplicate-definitions` 门禁之外的人工核对发现）。
- 验证：269 项 Node 回归（新增 4 项：`/v2` 只带 token、只放行两个写路由、`confirm` 强制、列表降级）、66 项 Python、68 项自测；真实 Chromium 打开面板确认卡片渲染与登录态正常。

## 0.9.3 — 2026-10-31（空间额度）
- **新增空间额度接口**。Mirasim 有两套额度，`/v1/limits` 只报 personal（`subject: usr_…`），**完全不认空间维度**——实测 `?space=` 和 `x-mirasim-space` 都被忽略。真正的空间账本在 `GET /v2/machines/<nodeId>/credit`，用 access token 鉴权、不需要签名或加密信封。
- 桥接器新增三个只读接口，均要求 `bridge_secret`：`GET /v2/machines`（可见机器/空间）、`GET /v2/machines/member-seats`（座位与归属）、`GET /v2/machines/<nodeId>/credit`（单节点额度）。只放行 GET。
- 新增 `lib/space-credit.js` 归一化上游响应：`space_funded` 区分「空间池有额度」与「机器余额非零」，`payer` 标出从哪套额度扣费，`empty_reason: space_empty` 表示空间未充值（正常状态，不是错误）。未知字段丢弃，不编造数值。
- 新增 CLI：`space-credit [nodeId] [--raw]`。
- 新增管理端操作 `space-credit`（`{account?, node?}`），宿主机与容器两层白名单同步放行，按只读操作处理。
- 安全性：`nodeId` 只接受 `pc-…`/`space-…`/`alloc_…` 形状，且**先做百分号解码再校验**——测试发现 `a%2F..%2Fb` 原本能绕成正则合法值，已修复并加回归，防止桥接器变成任意路径代理。
- 边界：不提供充值、转账、改 payer、改上限；`can.toggle`/`can.set_caps`/`can.transfer` 仅作为上游事实透出。详见 [空间额度说明](docs/SPACE-CREDIT.md)。
- 验证：261 项 Node 回归（新增 8 项）、66 项 Python 测试、68 项自测通过；对 `relay.mirasim.ai` 实测确认 `/v1/limits` 忽略空间参数、`space-316be` 账本返回 `balance 1182 / funded 1250 / used 68`、空空间返回 `space_empty`。

## 0.9.2 — 2026-10-24（local_only）
- 新增 `local_only` 单账号自用形态（默认关闭，升级不改变现有行为）：`single_concurrency` 把同一账号的在途推理请求压到 1 个；`idle_probe` 让健康循环在空闲期不再每 tick 发一次 `GET /v1/models`，只在超过 `idle_liveness_sec` 没有任何上游交互时探一次；额度/会员后台轮询下限拉长到 `quota_min_interval_sec` / `membership_min_interval_sec`。
- 静默不会掩盖故障：只有「上一次已知健康」时才跳过探测；不健康、或健康状态未知时照常探测。真实请求成功或失败都会重置静默计时；`/__status` 与账号摘要新增 `local_only` / `effective_concurrency`，页面不会再显示 3 而实际只放 1 个。
- 边界：只改本地并发、轮询和合成请求，**不改**签名、设备标识、`client_version` 或请求节奏，也不把流量伪装成官方客户端。目标是让上游看到本机真实形态，不是让它检测不出来。
- 验证：`tests/local-only.test.js` 11 项（配置校验、开关语义、并发闸门实际生效、空闲静默、不健康时继续探测、关闭时行为不变、状态如实报告、注册并发取小值、保存后同步 sub2api、同步失败不阻断保存）。
- **修复「登录状态」卡片显示「无法读取登录状态 · Unknown operation」**：宿主机 `panel-host.py` 与容器内 `panel-bridge.js` 的操作白名单都漏了 `reauth`，浏览器调用被直接拒掉。两处补上，并按只读操作处理（不抢升级/OAuth 的互斥锁）。同时删掉 `web/app.js` 里重复渲染的「需要重新登录」标签。
- 新增门禁 `test_every_console_operation_survives_the_host_and_container_allowlists`：从 `web/app.js` 的实际调用与 `lib/panel.js` 的操作名求出交集，校验两层白名单都不缺项。`profile/info` 是宿主机内部调用（`Console.attach` 直连 bridge），刻意不进对外白名单，测试里写明了这一点。
- **修复注册到 sub2api 的并发与本地闸门不一致**：`local_only` 把闸门压到 1，注册时却仍声明 `sub2api.concurrency`（默认 2）。sub2api 会按声明值真的并发发请求，第二个请求必然吃 503，还会被它记成上游不稳定。新增 `upstreamConcurrency()`：取闸门值与 `sub2api.concurrency` 的较小者，注册与更新账号时都用它。
- **后台改并发后同步到 sub2api 账号**：`settings` 保存成功后把同一数值 `PUT` 到 sub2api 账号；同步失败只提示、不判定保存失败（本地闸门已生效）。页面会明确显示「sub2api 并发已同步为 N」或未能同步的原因。
- 新增门禁 `tests/no-duplicate-definitions.test.js`：拒绝同一文件里重复的顶层声明，以及同一对象字面量里重复的键（后者运行时静默取最后一个值）。开发中反复出现整段编辑被应用两次的情况，这道门禁把它们变成测试失败而不是线上行为异常。

## 0.9.1 — 2026-10-24
- **修复升级在「记录原容器」阶段失败**（`snapshot` / `镜像不存在`）：服务器上 `mirasim-bridge:local` 这个回退标签被清理过，而运行中的容器本身正常。代理现在会用运行中容器的镜像 ID 把这个标签补回去——`docker tag` 只增加别名，不替换、不重启任何容器——然后照常继续升级。部署仍保持「准备阶段绝不改动运行容器」的约束。
- 多个账号运行在不同镜像上时不自动猜测回退点，明确返回 `rollback_tag_ambiguous` 并在页面说明原因；猜测会让其他账号失去回退能力。
- `docker image inspect` 返回的其他错误（如 Docker 服务不可用）保持原有错误码，不再被归为镜像问题。
- 验证：237 项 Node 回归、64 项 Python 测试、68 项自测通过。新增三条回归覆盖标签自动修复、跨账号镜像不一致时拒绝猜测、其他 Docker 错误码不被吞掉。

## 0.9.0 — 2026-10-24（本地升级包，未发布）
- **控制台重写**：新增 `web/tokens.css` 三层设计令牌（浅色 / 深色 / 跟随系统、`prefers-contrast`、`forced-colors`）；正文与次要文字对比度全部 ≥ 4.5:1（原次要文字 2.73–3.21:1）；`style.css` 392 处 px 改为 rem 令牌，浏览器缩放与系统字号生效；按钮最小命中区 44px。
- 语义与可访问性：跳转链接、landmark、表格 `caption` + `scope`、每控件 label 关联、`aria-invalid` 与字段级错误、进度条 `role`、`aria-live` 播报、`aria-current` 导航。
- 7 处阻塞 `confirm()` 换成页内对话框（焦点陷阱、Esc、恢复焦点）；**回退版本需手输「回退」二字**。暂停调度改为可撤销提示。
- 深链路由 `#/overview` 等，刷新与浏览器后退可回到原页；切页焦点移到标题。新增命令面板（`Ctrl/⌘+K`）、`/` 聚焦搜索、`g`+字母跳转、`?` 快捷键帮助。
- 卡片四态（加载/空/失败可重试/数据过期）；轮询失败退避 15→30→60 秒并显示数据新鲜度。
- 静态资源 `ETag` + `304` + gzip：`app.js` 107 KB → 33 KB 传输，轮询只回 304。
- **协议**：放通 `POST /v1/chat/completions`（实测真实路由，原样转发，不做协议转换）；`[1m]` 模型后缀改为透传（官方客户端默认就发 `claude-opus-5-5[1m]`），仅在白名单/黑名单匹配时剥除；`relayAgent` 扩展到 gemini/grok/qwen。
- **roster**：`agents` 完整解析 `label`/`contextWindow`/`maxOutput`/`autoCompactRatio`/`adaptive`/`default`/`effort`；新增 `modelInfo()` 合并视图与 `[1m]` 归一；新增 `pricing_usd` 归一化键名。
- 推理档：`off`（deepseek/dsh）纳入合法档位；新增 `constraints.adaptive_effort`（默认 **关闭**）与 `adaptive_default_effort`，开启后对 `adaptive` 模型发送 `thinking.type=adaptive` + `output_config.effort`。
- 模型页显示额度系数、上下文、最大输出、自动压缩、adaptive、上游单价，以及「已下架/未路由」计数与 roster 来源；支持排序与目录 JSON 导出。
- **登录失效可重新登录**：刷新令牌被永久拒绝（4xx / `invalid_grant` 等）时标记 `reauth_required` 并跳过冷却；账号页新增「登录状态」卡片，可为该账号重新授权，**只替换凭证文件**，账号名/分组/并发不变，旧凭证留作 `setting.previous.json`，新凭证原子写入并热加载，无需重启。429/5xx 仍按临时失败退避。
- 宿主部署工具（`deploy-agent.py`、`install-panel.py`）文件清单同步新增的三个 web 资源，避免升级后宿主机后台 404。
- 修复 `.dockerignore` 漏掉 `lib/roster.js`：构建上下文是白名单，宿主机测试全绿但镜像缺少该模块，容器启动即 `Cannot find module`。新增 `tests/docker-context.test.js`，读取真实 require 图与 `index.html` 的资源引用，静态校验构建上下文完整性。
- 验证：237 项 Node 回归、58 项 Python 测试、68 项自测通过。新增五类门禁长期生效：`design-tokens`（对比度/主题对齐）、`a11y-static`（结构/label/禁止阻塞对话框）、`panel-assets`（资源存在/304/gzip）、`reauth`（永久拒绝 vs 临时失败）、`docker-context`（构建上下文完整性）。详见 [UPGRADE-0.9.0.md](docs/UPGRADE-0.9.0.md)。
- 未验证：`adaptive_effort` 的线上线格式与 `/v1/chat/completions` 的真实推理响应——账号共享额度用尽，所有推理请求在请求体校验前即返回 429。真实浏览器与屏幕阅读器的人工走查也尚未进行。

## 0.8.10 — 2026-10-24（本地升级包，未发布）
- 请求体默认上限从 8 MB 提高到 64 MB，适应较长工具历史和图片请求；已有显式配置保持原值。
- 后台“账号管理 → 运行设置”新增请求体上限（1–1024 MB），保存后对该账号的新请求立即生效；修复托管账号实际使用主账号上限的问题。
- 真正超限时返回 HTTP 413 / `request_too_large` 并给出调整建议，不再误报 503“上游不可用”。
- 对齐 roster `2026-10-24.v3`：`ultra` 是真实推理档（`gpt-6-astra`、`gpt-6.1-sol`、`gpt-5.6-sol`、`gpt-5.6-terra`），`reasoning.effort` 原样透传，不再静默降级为 `max`；后台 GPT 默认推理档同步支持 `ultra`。
- 新增 `lib/roster.js` 解析 `/v1/model-roster`：`served` / `withdrawn` / `agents` / 每模型 `effort`、`pricing`、`quotaFactor`、`contextWindow`、`maxOutput`、`inputModalities` / `cli.minVersion` / `version`，未知字段丢弃，缓存 10 分钟。模型目录页显示档位与上下文规格；`/v1/models` 失败时改用 roster 的可路由集合，不再整页报错。
- 区分上游 429 的三种成因：共享额度用尽（`credit_exhausted_shared` / `x-mirasim-error: mirasim-router:quota_exhausted` / `x-router-failure: quota; scope=account`）、限流、凭证被拒。额度用尽不再被报成“上游不可用”，账号保持注册但标为不健康，后台显示“共享额度用尽 · N分”并保留 `retry-after`；健康循环在此时用 roster 确认 relay 与凭证存活。诊断导出新增只含枚举值的 `relay` 块，不导出上游自由文本。
- 实测确认控制接口 `/v1/models`、`/v1/limits`、`/v1/model-roster` 不校验请求签名，`/v1/device/session` 校验；桥接器现有签名规范被接受，`x-mirasim-client` 取值不被校验，因此 `relay.client_version` 保持不变，未改用新版桌面客户端的 NUL 连接签名规范（实测被当前 relay 拒绝）。
- 本地包包含下方 2026-10-06 的已有 GPT 兼容修复。升级步骤见 [UPGRADE-0.8.10.md](docs/archive/UPGRADE-0.8.10.md)。
- 验证：200 项 Node 回归、58 项 Python 测试、67 项自测通过；本地 mock 上游验证超过 8 MB 的 Messages、Responses、compact 请求完整转发，以及定长/分块上传的字节边界、旧配置、按账号隔离和运行中调整；另用 mock relay 复现 `/v1/models` 429 共享额度用尽而 roster 仍 200 的组合，验证分类、缓存、健康循环与面板回退。对 `relay.mirasim.ai` 的真实调用确认 roster 内容、签名接受性与 429 分类。未验证真实服务器或上游的大请求上限，也未在额度恢复后重测推理。

## 未发布 — 2026-10-06
- 修复 GPT 命名空间工具缺少 `description` 时被当前 Mirasim 上游拒绝的问题：只补齐缺失的空描述，兼容顶层工具与 Responses Lite 的 `additional_tools`，保留工具定义、多轮历史、模型名和推理档。
- 修复上游将参数错误放在 HTTP 200 SSE 中、且只有首行带 `data:` 时，被误报为 JSON 解析失败或通用 503 的问题。流式和非流式使用相同解析规则；参数错误在出流前返回 400，出流后发送标准错误事件，不重试推理、不伪造成功结束。
- 只返回允许的错误类别和参数路径，不回显上游原始消息或会话状态。非流式失败也记录到最近流错误诊断中。
- 真实桥接器验证：`gpt-6-astra`、`gpt-6.1-sol` 均通过带命名空间工具的流式两轮调用与结果续答；这不代表已验证生产 sub2 分组或已更新服务器。

## 0.8.9 — 2026-09-27
- 网页新增可用的邮箱验证码登录：发送 `/auth/code` 后输入验证码，最多重试 5 次；邮箱选项不再被禁用。上游发送验证码接口实测 HTTP 200，完整验证码校验仍需要用户收到的邮箱验证码。
- 新增“导入 JSON 凭证”：支持 Mirasim portable `access_token` / `refresh_token` / `device_private_key` 格式，也支持旧版 `auth.token` / `auth.refreshToken` / `device.privateKey` 格式。导入前通过 `/auth/me` 验证，保存时只保留必要凭证和过期时间，丢弃邮箱、套餐、admin_url、管理密钥等元数据。
- 导入使用独立 profile，不覆盖主账号；可直接托管到当前 bridge，随后按账号密钥注册 sub2。原始文件只在浏览器内存中读取，不上传到项目或 GitHub。
- 导入先在浏览器按字段过滤，再发送服务器；同一次请求支持响应丢失后重试，不重复保存。独立容器导入沿用宿主机网络配置，取消/过期/尝试耗尽的邮箱登录可重新发起。
- 真实验证：邮箱发送接口返回 200；portable JSON 经真实 `/auth/me` 校验并在临时目录导入成功，随后清理临时文件。真实邮箱验证码校验尚未完成实测；Chrome 使用模拟邮箱服务跑通错误重试、保存和托管。186 项 Node 回归、58 项 Python 测试及 67 项自测通过。

## 0.8.8 — 2026-09-27
- 修复 GPT Responses 参数丢失：保留 max_output_tokens、context_management、显式 store:true、previous_response_id、推理/工具/压缩历史；max_completion_tokens 转为输出预算，冲突时明确拒绝。保留已验证必要的 SSE 和字符串输入转换，truncation:auto 明确拒绝而不再静默忽略。
- 新增每账号 gpt_default_effort（默认 high），只在客户端及历史未指定推理档时补齐；网页可改为不干预或其他档位。显式 low/none/xhigh/max 等不被默认值覆盖，compact 不追加档位。high 可能增加耗时和 Token；连接性短测试显式使用 low。
- 修复 Responses 非流式聚合在终止快照仅包含部分 output 时丢失已完成的推理、工具或压缩项；支持 SSE 命名事件，保留工具输出中的自有字段。
- 移除非 Claude 模型在通用 400 错误后自动注入 Claude Code 身份的重试。上游模型在流末尾变化也纳入检测，forbid 策略会中断并返回流错误，不伪造完成事件。
- 账号页新增“最近 GPT 请求”：显示实际协议、发送/上游报告的推理档、历史条数、输出上限和推理 Token，不保存正文或会话 ID。
- 实际 relay 与本机 bridge 验证 gpt-6-astra Responses：约束计算、中文多轮记忆/算术及工具调用续答通过，上游报告模型一致；离线覆盖参数与历史完整性、显式推理档优先和流末尾替换。不能据此保证模型身份或所有任务的智力等效，详见 VERIFY.md。

## 0.8.7 — 2026-09-26
- 新增“用量统计”页：按当前账号、模型、UTC 今天/近 7 天/近 30 天查看输入、输出、缓存与推理 Token，显示每日趋势、成功/失败、最近 100 条明细，支持汇总与明细 CSV 导出。
- 直接观察 Messages / Responses / compact 上游 usage；不改写回复、不新增推理，累计事件不重复相加，断流/缺失字段显示部分或未知用量。各账号分目录持久化 30 天，容量上限、损坏行和落盘异常明确提示。
- 每账号可设置模型的 USD/百万 Token 单价，仅估算后续有完整用量的请求；历史估算保留当时价格，未定价不显示为免费。费用不等同 Mirasim 的额度或 sub2 账单，详细口径见 USAGE.md。
- 新增账号搜索、状态筛选、到期/异常排序；概览汇总三天内到期、已到期、低额度和待检查状态，失效快照不会被当作实时额度告警。
- 批量检测支持仅检测筛选结果、停止后续任务、仅重试失败账号；显示逐账号进度，停止不会把已发出的请求误标为未发送。
- 模型目录新增文本/系列/启用状态/本次测试失败筛选及复制模型 ID，筛选使用已获取的数据，不新增模型请求。
- 新增匿名诊断 JSON 下载：只导出当前读取的状态与计数，排除账号名、profile、邮箱、地址、密钥、token 和原始日志；导出不发起检测。
- 自动刷新只查询当前页面，普通状态 15 秒同步；账号检测、窗口检查与升级进行中缩短到约 2 秒。模型目录约 30 秒更新；隐藏页面暂停轮询，回来后立即同步。
- 连接检测新增只读结果接口，保留最后结果供页面自动读取，不重新探测上游。窗口任务和模型测试只由用户操作触发，状态轮询不会重复发送推理。
- 模型测试结果直接显示在对应行；不清空表格，不替换未变化的模型行、账号选择项和表单，保存未完成的输入不被刷新覆盖。
- 丢弃已切换账号的旧请求结果，升级时账号状态读取失败仍能继续显示部署进度；查询失败保留现有数据并提示自动重试。
- 补齐 Linux 镜像、systemd 安装与源码包中的用量模块；升级保留账号和数据卷。用量从部署此版本后开始记录，不补旧版历史数据。

## 0.8.6 — 2026-09-26
- 新增各 Mira 账号会员状态：从 `/auth/me` 读取 `plan` / `plan_exp`，展示套餐、到期时间、已到期/未知/查询过期；不把 access token 的 exp 当会员期限。不暴露邮箱、原始用户 ID、token。
- 概览各账号行显示会员摘要；账号页支持单独刷新。额度备注同步时附带已知的会员到期时间，保持 sub2 计费字段不变。
- 新增每账号可选“自动开启额度窗口”：默认关闭，网页选择模型与 5h/7d 后启用；按上游真实重置/空闲证据发送一次 `hi`，经过此账号密钥的实际桥接器、Messages 协议、max_tokens=16，不直连绕过账号路由。
- 同时到期合并一次；每账号默认 6 次/滚动 24h，上限 8 次，最小间隔 5 分钟。发送前落盘、按身份绑定、原子锁、重启防重复、业务流量预检、额度阻塞和失败退避；模糊结果与窗口已确认分开记录。
- 强制中断遗留锁或持久化记录丢失时停止发送并显示原因。新添加 profile 不继承已启用的自动任务。
- 补齐 Docker 和 systemd 安装需要的新模块及网页文件。操作与验证边界见 MEMBERSHIP-WINDOWS.md。

## 0.8.5 — 2026-09-26
- 手动“强制检查更新”绕过宿主机 60 秒缓存；显示检查时间、缓存状态和发布源类型，检查失败不再保留旧版本为“最新”。
- GitHub latest 源先查询 Release API，再获取同一仓库具体 tag 的清单；带缓存重验证请求头和随机查询参数，核对 tag/清单版本及镜像摘要。API 不可达时明确标记下载入口回退，不静默使用旧缓存。
- 固定版本地址明确显示“不会自动发现新版”，管理员可切换为同一 GitHub/GHCR 仓库的 latest，不能从网页传入任意 URL。已有自定义源保持不变。
- 当前运行版本高于发布源时单独提示，避免标成最新版。
- 安装器增加 `--follow-latest`，便于旧工具无法发现新版时一次修复宿主机工具和同仓库发布源；不改账号、数据卷或镜像仓库。见 UPDATE-TROUBLESHOOTING.md。

## 0.8.4 — 2026-09-26
- 只读刷新不再占部署/账号修改互斥锁，修复自动刷新与 OAuth 回调提交冲突；升级、容器启停和账号配置修改仍串行保护。
- 当前账号增加“查看/复制 bridge 密钥”：仅管理权限按需读取，不出现在概览和审计记录中，60 秒后或切换账号/页面时清除显示。sub2 上游账号已经自动填入此密钥；它不是 sub2 客户端用户 Key。
- 当前账号及全部账号增加连接检测：带各自密钥经过真实 bridge `/v1/models`，另从 sub2 发起目录请求检查反向连接。显示各段结果、时间与模型数，不生成推理、不强制恢复暂停账号；同账号重复检测合并并缓存 10 秒。
- 回调提交响应丢失时查询同一个登录会话，区分等待回调、验证中、已保存和失败；已保存不会再要求重新授权，托管重试幂等。新增“查询登录状态”按钮。
- 清理托管注册成功后的等待定时器。

## 0.8.3 — 2026-09-26
- 修正 0.8.2 的登录声明：当时网页没有 GitHub 选项，后台也拒绝 GitHub。此版补齐两层支持；Google/GitHub 真授权入口已验证返回 307，最终账号授权仍需用户完成。
- Profile 可留空自动生成，邮箱形式自动规范化；移除会抢在提交处理之前拒绝这些输入的 HTML 校验。邮箱验证码暂在网页禁用。
- 修复部署就绪条件：账号暂停、未接入 sub2 或上游暂不可用不再触发代码回退；检查本地鉴权状态响应与运行版本，单独记录调度状态。没有响应、无效响应或版本不符仍拒绝部署。
- 回退失败时保留只读诊断；错误显示具体步骤/目标和固定错误码，不输出 Docker 原始内容或凭证。任务已接受与执行完成分开显示，运行版本未知不再标成最新版。
- 修复 ZIP 将 PNG 当 UTF-8 文本损坏的问题，CI 逐文件比对源字节；图标随宿主机安装/自更新恢复。
- 新增旧后台锁定的恢复入口 `install-panel.py --repair-recovery`，保留快照和凭证，重试恢复容器；见 RECOVERY.md。

## 0.8.2 — 2026-09-26
- 尝试修复 profile 输入与登录错误提示；本版仍漏接 GitHub，并受浏览器原生表单校验影响（在 0.8.3 完整修复）。
- 保留 0.8.1 的动态模型目录、额度同步和响应保真修复。

## 0.8.1 — 2026-09-26
- **模型目录和协议保真修正**：支持 `data/models/items/result` 目录形状，默认不隐藏 fable 或新模型；没有本地过滤时原样转发 `/v1/models`，只在显式策略命中时重写目录。网页和 sub2 同步使用同一目录解析器。
- **额度快照增强**：兼容百分比窗口、未发布预算、paid/status 字段；结构化剩余比例和更新时间继续写入 sub2 账号备注，且不修改 sub2 本地计费余额。
- **独立账号登录提示修正**：邮箱不再被浏览器填入 profile 目录名；页面自动生成合法 profile，并向用户显示具体的参数错误。
- **响应头最小化**：移除 bridge 自定义请求 ID 响应头，流式内容和模型响应字段仍按上游透传；内部错误 ID 只留在本地诊断状态。

- **模型目录自动获取**：默认不再按写死的四个系列过滤（`model_filter` 默认为空），上游目录里出现的任何模型/系列（例如新出现的 GLM）自动进入目录、自动同步到 sub2 模型映射；模型页打开即加载，无需手动点击。`model_block`（默认屏蔽 fable）和 `disabled_models` 仍然生效，被屏蔽/未放行的模型会明确标出原因。
- **反代不改变模型指纹（配对复核）**：同一请求分别直连 Mirasim 会话和经 bridge 转发，7 个模型的 HTTP 状态、响应 `model`、消息 id 前缀、`usage` 字段、`message` 字段、事件类型序列、stop_reason 全部一致；Claude opus-4-8 / sonnet-5 / haiku-4-5、Kimi k3、GLM 5.3 flash 经 bridge 6 道推理题全部答对。流式事件逐字节透传，bridge 只在请求侧做上游强制要求的改写。详见 VERIFY.md。
- **控制台换用 Mirasim 图标与配色**：侧栏、登录页和浏览器标签页使用 Mirasim 应用图标，配色改为与图标一致的靛蓝；宿主机自更新和安装器会一并分发图标文件。
- **概览新增“请求趋势”与“各模型延迟”**：每分钟一格的最近 60 分钟成功/失败/被替换柱状图；按模型统计最近 40 次真实请求的首字节、中位和 P95 耗时，模型目录里也显示。“上游最近成功”卡片显示最后一次真实请求成功的时间和 relay 就绪状态。
- **运行日志页**：直接在网页查看 bridge 进程最近 400 行日志（内存缓冲），支持过滤、每 15 秒自动刷新，不再需要进服务器看容器日志。
- **Kimi 推理档可在网页调整**：运行设置新增“Kimi 推理档”（low/不干预/high/max）。选“不干预”时 bridge 不再改写 Kimi 请求，保留其原始推理行为。
- **网页开启 Codex 专用账号**：账号页新增“Codex 专用账号”卡片，按账号启用/关闭、选择 openai/composite 分组、可选账号名。保存后立即注册并进入调度；关闭会暂停该 sub2 账号但不删除。选到 anthropic 分组会被拒绝并说明原因（Responses 会被转成 Messages，Codex 审批/工具参数丢失）。不再需要进容器改配置。
- **新增账号时分组改为下拉选择**：从 sub2 读取 anthropic/composite 分组列表，也保留手动输入 ID。分组列表在 bridge 侧缓存 60 秒。
- **减少发往 Mirasim 的合成探测**：relay 后端下，一个健康周期内刚有真实请求成功，就不再额外发 `/v1/models` 探测；空闲时探测频率不变。
- 健康循环按账号分批并行（每批 4 个），账号多时 tick 时长不再随账号数线性增长；网页一览并行读取各目标状态。
- 验证：122 项 Node 测试（新增 Codex 面板操作、探测省略）、67 项自测、41 项 Python 测试。

## 0.8.0 — 2026-09-26

- **多个 Mira 账号共用一个 bridge（托管模式）**：不再为每个账号起一个容器。主 bridge 按 sub2api 出示的密钥区分账号：每个 profile 有自己的 `bridge_secret`、凭证、sub2 账号名/分组、并发与模型策略、额度和调度状态机，但对外只有一个 base_url。配置项 `accounts.hosted`；网页“新增账号”默认勾选托管，登录完成后自动托管并注册到 sub2。原有的独立容器方式保留，作为需要隔离时的备选。
- **网页一键完整升级**：升级时从同一个经过摘要固定、版本校验和自测的镜像中取出宿主机工具（部署服务、后台页面），写入 `/opt/mirasim-deploy` 并在容器就绪后重启自身服务；回退同时恢复上一版宿主机工具。以后不再需要为了更新页面进服务器终端。从 0.7.x 升到 0.8.0 仍需最后一次运行 `install-panel.py`（见 UPGRADE-0.8.0.md），之后全部在网页完成。可用 `self_update: false` 关闭。
- **网页后台重做账号视图**：概览新增“全部 Mira 账号”一览（托管账号 + 独立容器）：调度状态、Codex 状态、5 小时/7 天剩余额度条、在途与成功/失败计数，点击即切换当前账号；顶部账号选择器；账号页新增“暂停调度/恢复调度”（手动暂停后健康循环不会自动恢复）、“托管到当前 bridge”“移出托管”；运行设置、模型目录、单模型测试都按账号生效并写入该账号自己的配置文件。
- **模型指纹与推理复核（本机独立会话，2026-09-26）**：Claude opus-4-8 / sonnet-5 / haiku-4-5 与 Kimi k3 自报身份正确、响应 `model` 与请求一致（haiku 以带日期别名返回，按客户端规则视为同一模型）、5 道确定性推理题全部答对、UTF-8 无替换字符；GPT 与 DeepSeek 本机仍返回上游无容量，无法复核。上游目录新增 `claude-fable-5-1`、`claude-opus-5-5`、`glm-5.3-flash`（GLM 不在默认放行范围）。详见 VERIFY.md。
- 状态接口新增 `account`、`hold`、`accounts[]`；优雅退出会先暂停所有托管账号再排空；`/__status` 对旧就绪检查保持兼容。
- 验证：120 项 Node 测试（新增 6 项托管账号）、67 项自测、41 项 Python 测试（新增 6 项宿主机自更新）；桌面、手机（390px 无横向滚动）、深色模式截图。真实多账号注册、服务器上的宿主机自更新仍需验收。

## 0.7.2 — 2026-09-26

- **Claude 身份提示词只注入 Claude 模型**：实测 relay 只对 Claude 强制要求。此前给所有模型注入，导致 `gpt-6-astra` 等 GPT 模型、Kimi 自称 Claude Code。若 relay 对其他模型也返回“rejected as invalid”，会自动注入后重试一次。可用 `constraints.cc_identity_models` 调整。
- **识别模型替换**：比较请求模型与响应 `model` 字段（规则与桌面客户端一致），统计替换次数并记录最近一次。`constraints.model_fallback=forbid` 时，在发出任何字节前中断被替换的轮次。检测方法和结果见 VERIFY.md。
- **Codex 专用账号（可选）**：`sub2api.openai_account` 会自动注册一个 platform=openai 账号，只映射 GPT 模型。sub2api 原样转发 `/v1/responses`，不再经过 Responses→Messages 转换，Codex 的工具和审批参数可以完整保留。见 CODEX.md。
- **安全加固**：
  - 必须配置非空 `bridge_secret`。
  - session 后端只放行 Messages/models 路径。
  - 面板新增账号时，注册地址只能是本机或同一 Docker 网络。
  - 面板写配置只改磁盘上的对应字段，不写入环境变量注入的密钥。
  - 转发前移除 cookie、x-panel-key 和 proxy-authorization。
  - 宿主机服务限制并发连接数；拒绝请求前先读完小请求体，避免对方收到 TCP 重置而看不到错误信息。
- **网页后台**：
  - 重新设计，支持深色模式和手机。
  - 额度按剩余比例变色，显示相对时间。
  - 新增请求统计、模型替换记录、Codex 账号状态。
  - 可按账号实时调整并发（不需重启）和模型替换策略。
  - 可按系列批量启停模型，版本页可检查更新。
- 修复面板请求体按分片解码可能拆坏中文的问题。修复 0.7.2 开发中引入的账号名校验错误，并增加回归测试。
- 验证：
  - 通过：114 项 Node 测试、67 项自测、20 项 Python 测试，以及桌面、手机、深色模式截图。
  - 本机真实调用：Claude 与 Kimi。
  - 需在服务器验收：GPT 原生 Responses 路径、Codex 权限模式。
- **升级提示**：网页和宿主机服务需重新运行 `install-panel.py`（见 PANEL.md）；只升级 bridge 镜像不会更新它们。

## 0.7.1 — 2026-09-25

- 修复上游空 SSE 流被提前返回为 HTTP 200 的问题：收到可识别的协议事件后才开始下发流；空流、初始错误、协议不匹配、首事件超时返回明确 503。
- 已经开始的流意外结束时返回协议内错误事件，不再只断开连接；不伪造 finish_reason、message_stop 或 response.completed，不自动重放推理。
- 流式响应禁用代理缓冲/转换；添加 x-bridge-request-id、脱敏 stream_failure 日志和状态中的 last_stream_error，便于区分上游中断与客户端协议配置问题。
- 新增 13 项 SSE 回归覆盖空流、仅心跳、初始/中途错误、非法 JSON、协议错配、编码异常、超时、TCP 中断与工具调用。没有该次请求的客户端/模型/路径证据，不能据此断言用户所报错误的唯一根因。

## 0.7.0 — 2026-09-25

- 新增专用 `/panel` 管理后台：运行状态、Mirasim 额度、模型启停/测试、profile 列表和独立账号登录。
- 新增真实邮箱验证码登录：沿用客户端的 `/auth/code` 与 `/auth/verify`，不再把邮箱登录错误地当成 OAuth provider。
- 新增 Google/邮箱两种网页登录入口；每次登录仍写入独立 profile，不覆盖原账号。
- panel key 独立于 bridge secret、Mirasim token 和 sub2api 管理 Key；网页不挂 Docker socket。
- 宿主机网页增加受管账号启停、独立 profile 容器创建和 sub2 自动注册、升级与回退真实进度、操作记录。后台仅接受配置的 HTTPS Origin 和固定操作。
- 87 项 Node 回归、19 项 Python 测试及 Chrome 桌面/手机交互验证通过；邮箱接口与 Docker 使用模拟服务验证，实际邮件发送与服务器容器运行需验收。

## 0.6.1 — 2026-09-25

- 宿主机部署工具增加可选的 GitHub 指令检查，可从对话中的 GitHub CLI 或 Actions 页面请求升级/回退，无需 SSH 或公网入站端口。
- 服务器只读取固定仓库的指令，不需要 GitHub Token。指令有目标、有效期和持久化去重，只支持固定升级/回退动作。
- `enable-remote` 更新宿主机工具并保留现有部署密钥、账号列表与 Compose 配置。旧服务须通过网页终端/服务器面板接入一次，不能仅靠更新镜像完成。
- 修复部署状态写盘失败后，内存仍提前更新造成指令被误记为已处理的问题。
- GitHub 工作流下发成功不表示服务器升级成功；当前没有远程状态回传，真实结果仍通过本机状态接口查看。见 REMOTE-CONTROL.md。

## 0.6.0 — 2026-09-25

- 新增可选的宿主机部署 API：固定 HTTPS 发布源、指定仓库的镜像摘要、独立 Bearer 密钥、异步状态查询。模型容器不获取 Docker 管理权限。
- 镜像拉取、版本检查与自测先于停服；只重建已配置且正在运行的 bridge。保留数据卷、凭证和原版 sub2api。
- 注册/健康检查失败尝试恢复各账号原镜像；保存切换记录用于部署进程中断后恢复。回退失败时阻止新升级，并提供重试回退接口。
- 附 GitHub Actions：测试、发布 Linux amd64/arm64 镜像、源码 ZIP 和 deploy.json，供服务器网络拉取。工作流尚未在用户仓库实际执行。
- 8 项 Python 部署回归、82 项 Node 回归、67 项自测。真实 Docker/systemd 运行仍需服务器验收。操作说明见 NETWORK-DEPLOY.md。

## 0.5.0 — 2026-09-25

- 新增 Google OAuth 独立 profile 登录：一次性 state 验证、隐藏输入回调地址、新设备密钥与凭证单独保存，不修改原账号文件或调用退出接口。
- 每个 profile 使用独立容器和 sub2api 账号，提供 Docker 网络与 Linux host 网络模板；既有账号分组默认保留。
- 每 5 分钟读取真实 Mirasim limits，将剩余额度与重置时间同步到受管账号备注，保留手写内容；不修改本地计费限额或 Quota Keeper。
- 默认排除三个当前不可用的 DeepSeek 型号；可显式重新启用。Kimi 默认 low effort、并发 1，保留调用方推理参数；诊断默认 128 token/30 秒，不自动重试。
- 流式响应在终止事件到达后结束，正确处理拆分 UTF-8、背压、断流与提前结束的长度头。
- 82 项 Node 回归、67 项自测通过。真实 Kimi 低 effort 请求仍在 45 秒超时；DeepSeek 复测仍上游 503。Linux Docker 运行与第二个真实 Google 登录需服务器验收。
- 完整升级与多账号说明见 UPGRADE-0.5.0.md、ACCOUNTS.md。

## 0.4.3 — 2026-09-25

- 修复实际部署发现的模型注册缺陷：sub2api sync-upstream 返回目录不等于已保存 model_mapping；GET models 的平台默认列表不能作为成功依据。
- 注册、健康重验、手动恢复均显式保存原名映射并精确回读。变化时先暂停，验证后恢复；未变化时不重复写入/暂停。
- 保留 GET 账号返回的非敏感凭据字段，并让 sub2api 保留未提交的 API Key，避免仅更新 model_mapping 时丢失 base_url。
- 新增 9 项模型同步测试（包含一个父测试与八个场景）；共 71 项 Node 测试。升级不需要重新初始化数据卷，见 UPGRADE-0.4.3.md。

## 0.4.2 — 2026-09-25

- 保持原版 sub2api，新增独立 Docker/Compose 部署，不修改插件能力或 Quota Keeper 绑定。提供加入现有 Docker 网络和 Linux 原生宿主网络两种配置。
- 镜像只含运行代码和许可文件；.dockerignore 使用白名单，凭证/管理 Key 不进入构建上下文。setup 在无网络容器中初始化可写数据卷，服务以 UID/GID 1000 运行。
- 重复初始化保留已轮换凭证和配置；增加停止服务后经 stdin 验证并原子写入配置的工具，避免手动复制文件改变属主。
- 新增鉴权的 `/__live` 和容器健康检查；`/__health` 保持上游就绪语义。新增 status 命令和 sub2api 调度状态字段。
- 配置解析错误不回显可能包含密钥的 JSON 片段。
- 官方 Compose CLI v5.5.1 离线解析通过；没有 Docker Engine，未宣称镜像 build/run 或 Linux 真机验收通过。
- 67 项自测、62 项 Node 回归测试通过。

## 0.4.1 — 2026-09-25

- 修复令牌刷新后写盘失败丢失轮换凭证、迟到认证失败误伤新票据、认证拒绝复用旧票据、共享认证等待不能及时取消等问题。
- auth/admin 增加绝对超时；刷新尊重 Retry-After；凭证与 Responses JSON 形状验证；模型列表与 count_tokens 统一过滤；断流正确关闭并计错。
- 停服总超时覆盖注册、暂停及 drain；初始探测期间也处理退出信号。健康循环异常计入失败，账号查找分页并拒绝重名，手动操作不复用旧 state ID。
- 安装器支持无参数升级，检查实际生效的自定义凭证路径和目录写权限，生成足够长的 systemd 停止超时；私有包默认不附带不必要的 server.cjs。
- 67 项自测、55 项离线回归通过。真实 models/limits/model-roster 均 200；Linux 真机未验证。详见 AUDIT.md。

## 0.4.0 — 2026-09-25

- 参考 cpa-plugin-mirasim 提供独立 Node relay 后端：Ed25519 签名、X25519/HKDF/ChaCha20 加密元数据、短期设备票据与续期；无需 server.cjs / Claude CLI / 常驻会话。
- 提前刷新 access token、单实例并发合并与跨进程刷新锁、轮换凭证原子持久化。推理鉴权失败不自动重放；票据 404/501 的 access token 签名回退与其他错误退避分开处理。
- GPT 原生 Responses / compact、Codex 路径别名、SSE 直传与 JSON 聚合；补齐 CPA 的 Codex 请求字段规范化，不注入 CC system。未实现 Chat Completions 或跨协议翻译。
- 新增 quota 命令与签名 limits/model-roster 端点，额度查询不触发推理；保留四模型系列及旧 session 后端。
- 发现新版桌面 setting.json 为 mrs1 机器加密；增加原机凭证导出。私有包只导出当前账号及设备字段，不再携带其他 provider Key，不改桌面原文件。
- 新安装默认 relay；已有配置保持 session，切换需显式编辑 backend。更新 Linux 安装器、使用说明、打包文件和第三方 MIT 许可。
- Windows 实际直连：models/limits 200，Claude Messages / GPT Responses / Kimi Messages 200 + OK；DeepSeek 当前 503。Linux 真机、真实 compact/工具执行仍待验收。

## 0.3.0 — 2026-09-25

- 默认模型白名单扩展到 Claude、GPT、DeepSeek、Kimi；请求校验、模型列表及 doctor 使用同一过滤规则，模型名不做替换。
- 新增 `models` 列表/分类/单型号检测；`test` 默认经过桥接器，`--direct` 才直连，并修复旧 test 丢失随机路径前缀的问题。
- 检测识别 HTTP 错误、SSE error、流中断和空正文；失败退出码 1，避免 200 假阳性。
- 新增 MULTI-MODEL.md，明确仍为 Messages 协议，没有新增 Chat Completions/Responses 转换。
- 经新版桥接器实测 Claude、GPT、Kimi 正文 OK；DeepSeek 三个型号当前返回上游 503 no upstream available。没有改线上注册或调度。
- 内置自测 67/67；离线测试 20/20。Linux 真机仍待验证。

## 0.2.0 — 2026-09-25

- 修复保活 PID 为空时误选其他会话、缓存与健康检查隔离不一致的问题。
- 发现/观测输出隐藏随机路径凭证；状态端点也需 bridge_secret；错误载荷日志改为默认关闭。
- 修复并发 PAUSE/RESUME 顺序竞争；注册先暂停再更新，新账号先在分组外创建。
- 移除“域名必定异机”的阻断判断，使用实际模型同步证明可达性，并周期重验。
- SSE 客户端断开时取消上游，增加响应头及无活动超时，限制缓冲响应大小。
- 清理 Connection 指定的逐跳头；请求未经过解压处理时要求 identity 编码。
- Retry-After 生效；采样重试只在明确的参数错误时触发，重试响应统一处理。
- 改正先杀保活再排空请求的退出顺序，systemd 使用 KillMode=mixed。
- 配置参数校验、深拷贝数组、原子状态写入、doctor JSON 失败退出码。
- 安装脚本检查服务用户权限，保留配置和刷新后的登录态，支持 Docker/异机访问地址。
- 添加离线 HTTP/注册状态测试与 ZIP 打包、哈希校验脚本。

验证：内置自测 67/67；离线 Node 测试 14/14；Bash 语法检查通过。真实 Linux 安装与本轮真实 relay 调用尚未验证。
