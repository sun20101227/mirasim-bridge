# mirasim-bridge

把 Mirasim 的 **Claude、GPT、DeepSeek、Kimi、Gemini、Grok** 模型桥接到固定 HTTP 端口，通过标准上游账号接入原版 sub2api。当前版本 **0.9.14**，支持网页管理、网络升级接口、**多个 Mira 账号托管在同一个 bridge**（sub2api 按密钥区分）、个人/空间双账本额度备注同步、独立容器和 systemd，不需要更换 sub2api 或占用现有插件能力。

**0.9.14**：针对 OpenAI → Mirasim `/v1/messages` 转译请求遇到上游 `404 model_unavailable`（如 `deepseek-harness` 带 `output_config`/`max_tokens=128000` 触发上游路由拒收而 `"hi"` 可正常 200），增加三级自动降级重试（依次尝试补齐 `thinking.type=adaptive` → 移除 `output_config/thinking` → 降级 `max_tokens=8192`），命中即直接返回 200 并记录命中的降级步，避免上游 404 触发 sub2api 30 分钟冷却。

**0.9.13**：修复 OpenAI → Mirasim `/v1/messages` 协议转译请求携带客户端 OpenAI/dsh 请求头的问题（转译路径改发干净的 Anthropic Messages 标准头，不透传 `user-agent`/`openai-*`/`anthropic-beta` 等）；按 Mirasim 模型族规范 `reasoning_effort` 映射（`deepseek-*` 映射至 `off`/`low`/`high`/`max`，避免发出不兼容的 `medium`）；修复转发告警日志里账号名恒显示 `[main]` 的 typo（改为真实 `ctx.key`），并在上游 4xx 告警中附带不含提示词的请求结构摘要（keys/stream/max_tokens/tools/effort/ua）以便一键定位上游拒绝字段。

**0.9.12**：默认关闭桥接器本地冷却/退避（`backoff.enabled: false`，避免上游 429/529 或探测限流把账号锁在本地冷却期）并清空默认 `disabled_models`（不再默认禁用 `deepseek-flash` 等 DeepSeek 模型）；修复 `cmdRegister()` 在 `group_ids` 含已删除分组（HTTP 404 `group not found`）时每 5 分钟先把既有账号置为暂停再报错失败的 bug（改为 `sync_models: false` 不预暂停既有账号，遇到 404 分组自动保留 sub2api 当前分组继续完成更新）；补齐转发 4xx / 本地拒绝的控制台日志并兼容无 `/v1` 前缀路径，修复 `lib/openai-messages.js` 中 `/v1/responses` 流式转译在 thinking 块后的 `output_index` 跳号并补齐 `output_text.done` / `function_call_arguments.done` 事件。

**0.9.11**：新增 OpenAI ↔ Mirasim Messages 协议适配层（`lib/openai-messages.js`）——对 Mirasim 上游只走 `/v1/messages` 的系列（`deepseek-*`、`claude-*`、`glm-*`、`kimi-*`），收到 `POST /v1/chat/completions` 或 `POST /v1/responses` 时自动翻译为 `/v1/messages`（带 `x-mirasim-agent: dsh` 等正确标识）并将流式 SSE / 非流式 JSON（含思维链 `reasoning_content`、工具调用 `tool_calls`/`function_call` 与 `usage`）转回 OpenAI 格式，彻底修复 `dsh` / sub2api OpenAI 账号调用 `deepseek-flash` 报上游 `404 model_unavailable` 的问题；`gpt-*` 保持原生直传。

**0.9.10**：移除 `/v1/responses` 与 `/v1/responses/compact` 对 `gpt-` 模型前缀的本地硬拦截，允许 `deepseek-flash` 等非 GPT 模型透传至上游，同时限制 `gpt_default_effort` 仅作用于 `gpt-*` 模型。

**0.9.9**：默认关闭通过 sub2api 管理员密钥自动更新/覆写账号模型列表（`sub2api.sync_models: false`）——启动注册、健康循环与手动恢复不再调用 `sync-upstream` 或覆写 `credentials.model_mapping`（避免把 sub2api 侧手动配置好的模型列表如含 DeepSeek 的 OpenAI 账号覆盖成仅剩 GPT），自动 PAUSE/RESUME、额度备注同步、并发同步等其余功能保持不变。

**0.9.8**：适配 Mirasim 按额度计费模型并彻底区分**个人额度（Personal · `/v1/limits`）**与**空间额度（Space · `/v2/machines`）**——支持纯额度响应、在概览/账号列表/sub2api 备注中分账展示具体余额与付费来源、支持一键在空间额度与个人额度间双向切换，并移除缺少旧订阅到期时间导致的误报告警；修复生产日志暴露的 30 秒死循环探测刷屏（`needsReauth` 死凭证自动停探且支持磁盘替换凭证热恢复、`429 credit_exhausted_shared` 严格遵守 `retry-after` 探测冷却）、`sub2apiRequest` 吞掉服务端错误信息（明确提示 404 不存在分组）、多账号 `ScheduleState` 调度日志缺少账号标识，以及 `sync-upstream` 在登录失效时误报拓扑错误。

**0.9.7**：修复反代与 sub2api 的模型列表加载与自动同步问题——relay 后端 `GET /v1/models` 在上游 429/5xx 时自动降级 `/v1/model-roster`（不触发退避）；修复 sub2api Codex（OpenAI）账号回读校验失败、共享额度耗尽时健康循环跳过 `model_mapping` 同步，以及 `config.example.json` 残留旧 4 系列白名单的问题；修复 `backend: "space"` 的 `getCatalog()` 并发竞态/断连卡死、`probeUpstream`、面板门禁与 `[1m]` 模型启停，以及 `deploy-agent.py` 对 `space` 后端的升级就绪探测。

**0.9.6**：新增 `space.session_reuse`（默认关闭）——开启后复用上一个回合的 `sessionKey`，只付一次约 19k tokens 的 agent 基线。上下文会跨请求累积，仅在单用户部署使用；`max_concurrency > 1` 时自动退回干净会话（并发共用会话会串流）。

**0.9.5**：新增 `backend: "space"`——把 `/v1/messages` 变成**云空间里的 agent 回合**，费用从空间额度扣。通道是 WebSocket（`/v2/gateway/session` → `wss://…/v2/gateway/ws` → `prompt` 帧），不是 HTTP 路由。语义差别如实暴露：tools 被丢弃、不返回 tool_use、每次约 19–20k tokens 的 agent 基线。流式打开在 `streaming` 阶段而非首个 token，带 15s 心跳与 50ms 合并；客户端断开时向空间发 `stop`。见 [空间后端](SPACE-BACKEND.md)。

**0.9.4**：空间额度可在网页端选择——「运行概览」新增空间额度卡片，列出每个空间/机器的余额与当前付费来源，一键把有余额的空间设为付费来源。`/v2` 请求改为只发 access token，与官方客户端的调用方式一致。见 [空间额度说明](SPACE-CREDIT.md)。

**0.9.3**：新增**空间额度**接口——Mirasim 的 `/v1/limits` 只报个人额度、不认空间；真正的空间账本在 `/v2/machines/<nodeId>/credit`，桥接器现在以 `bridge_secret` 鉴权透出（`/v2/machines`、`/v2/machines/member-seats`、`/v2/machines/<nodeId>/credit`），并提供 `space-credit` 命令。见 [空间额度说明](SPACE-CREDIT.md)。

**0.9.2**：新增 `local_only` 单账号自用形态（默认关闭）：把同一账号的在途请求压到 1、空闲期不再每 tick 探测上游、额度/会员后台轮询拉长。修复「登录状态」卡片报 `Unknown operation`（宿主机与容器两层操作白名单都漏了 `reauth`）；修复注册到 sub2api 的并发与本地闸门可能不一致。见 [变更记录](CHANGELOG.md) · [降低暴露面说明](LOCAL-ONLY.md)。

**0.9.0 本地升级包**：控制台整体重写为设计令牌体系（对比度全部 ≥ 4.5:1、rem 字号、44px 触控、三态主题、深链路由、命令面板、无阻塞对话框），静态资源改用 ETag + 304 + gzip；协议侧放通 `/v1/chat/completions`、透传 `[1m]` 模型后缀、完整解析 roster `agents`，并新增**登录失效后可重新登录**（只替换凭证，不改账号配置，无需重启）。升级前请读 [0.9.0 说明](UPGRADE-0.9.0.md) —— 宿主机后台必须一起更新。

**0.8.9**：恢复邮箱验证码入口，新增 portable/auth-device JSON 凭证导入、取消登录和导入重试保护。在“账号管理 → 新增账号”选择邮箱登录，或选择 JSON 文件后导入。导入前校验身份，仅保存必要凭证，可自动托管到当前 bridge；同名 profile 不覆盖。操作和验证范围见 [网页后台说明](PANEL.md) · [账号导入说明](ACCOUNTS.md)。

**0.8.8**：修复 GPT 输出预算、上下文压缩和存储设置被删除/覆盖的问题，补全非流式推理与工具历史，移除 GPT 报错后错误注入 Claude 身份的重试。新增可调整的 GPT 默认推理档（high，仅补客户端未指定的档位，可能增加耗时与 Token）和“最近 GPT 请求”诊断卡；修复晚到的模型替换检测。已通过实际 gpt-6-astra Responses 多轮/工具测试，详见 [GPT 接入与排查](CODEX.md) · [验证记录](VERIFY.md)。

**0.8.7**：新增按账号、模型和时间查看 Token 消耗、每日趋势、请求明细和 CSV 导出；支持自定义单价估算，记录保留 30 天，未知用量明确标记。网页改为局部自动刷新，新增账号筛选、提醒、批量检测控制、模型查找和匿名诊断导出。操作与费用口径见 [用量统计](USAGE.md) · [网页管理](PANEL.md)。已有网页升级服务可在“版本与升级”检查并升级，成功后刷新网页。

**0.8.6**：新增每账号会员到期展示，以及可选的 5h/7d 自动窗口任务（按需发送一次 hi，默认关闭、限制次数、持久化防重、复查确认）。使用方法和计费说明见 [会员与窗口](MEMBERSHIP-WINDOWS.md)。

**0.8.0**：多个 Mira 账号共用一个 bridge 地址，网页登录后自动托管并注册到 sub2；网页升级同时更新宿主机后台，不再需要进服务器终端（从 0.7.x 升级需最后一次运行安装器，见 [UPGRADE-0.8.0.md](UPGRADE-0.8.0.md)）；网页新增全部账号一览、按账号暂停/恢复调度。

0.7.2 只对 Claude 模型注入 Claude Code 身份提示词（GPT/Kimi 不再自称 Claude Code），识别 relay 的模型替换，并新增 Codex 专用 openai 账号：[CODEX.md](CODEX.md) · 检测报告 [VERIFY.md](VERIFY.md)。流式排障见 [STREAM-TROUBLESHOOTING.md](STREAM-TROUBLESHOOTING.md)。这不是 OpenAI Chat Completions 转换功能；客户端协议仍需正确配置。

**无需 SSH，在对话或 GitHub 里触发升级：**见 [REMOTE-CONTROL.md](REMOTE-CONTROL.md)。服务器主动读取升级指令，无需公网管理端口。已安装的旧版部署工具需要通过云厂商网页终端/服务器面板更新一次；这里不能凭空接入一个没有远程控制通道的服务器。

专用管理后台：将宿主机 **8790** 反代为 HTTPS 域名，打开 `/panel` 可查看全部账号的调度状态与真实 Mirasim 额度、按账号暂停/恢复、模型启停/测试，使用 Google/GitHub 授权、邮箱验证码或 JSON 凭证导入添加账号（默认托管到当前 bridge），并一键升级/回退（含宿主机后台）。先通过网页终端安装一次后台，操作见 [PANEL.md](PANEL.md)。8787 的单 bridge 页面仅提供部分功能。

**以后不想手动上传 ZIP：**见 [NETWORK-DEPLOY.md](NETWORK-DEPLOY.md)。一次性安装宿主机部署工具后，可用带独立密钥的 HTTP 接口拉取固定发布源并更新镜像，失败尝试回退。源码与发布入口：[GitHub](https://github.com/sun20101227/mirasim-bridge) · [最新版本](https://github.com/sun20101227/mirasim-bridge/releases/latest)。服务器仍需按说明接入一次。

**已部署 0.7.x 的用户请按 [UPGRADE-0.8.0.md](UPGRADE-0.8.0.md) 升级**（更早版本先看 [UPGRADE-0.5.0.md](UPGRADE-0.5.0.md)）。新增账号操作见 [ACCOUNTS.md](ACCOUNTS.md)。

本版参考 [KIDA-MNESIA/cpa-plugin-mirasim](https://github.com/KIDA-MNESIA/cpa-plugin-mirasim) 移植了设备签名、加密元数据、票据缓存、token 刷新、GPT Responses/compact 和额度查询，见 [RELAY.md](RELAY.md) 与 [许可说明](THIRD-PARTY-NOTICES.md)。

**保持原版、使用配套容器请读 [DOCKER.md](DOCKER.md)**；原生 systemd 部署见 [DEPLOY.md](DEPLOY.md)。变更记录见 [CHANGELOG.md](CHANGELOG.md)。[DESIGN.md](DESIGN.md) 保留历史实验，运行方式与默认参数以本 README、示例配置和当前代码为准。

## 验证范围

0.9.0 本地包：237 项 Node 回归、64 项 Python 测试、68 项自测通过。新增五类长期门禁：`design-tokens`（两套主题 × 8 文字令牌 × 8 背景的对比度、主题令牌对齐）、`a11y-static`（caption/scope、控件 label、跳转链接、禁止阻塞对话框、主题与 hash 路由）、`panel-assets`（每个注册资源真实存在以防打包漏文件、304、gzip）、`reauth`（永久拒绝与临时失败的区分、重新登录只换凭证）、`docker-context`（沿真实 require 图校验 `.dockerignore` 白名单，防止镜像缺模块）。对 `relay.mirasim.ai` 的实测确认：控制接口（`/v1/models`、`/v1/limits`、`/v1/model-roster`）不校验请求签名，`/v1/device/session` 校验；`/v1/chat/completions` 是真实路由（封装请求得 429，伪路径得 404 `not an endpoint on this router`）；未封装的裸签名会被判 `client_outdated`。**未验证**：`adaptive_effort` 的 `thinking.type=adaptive` 线格式与 `/v1/chat/completions` 的真实推理响应——账号共享额度用尽（`credit_exhausted_shared`，`retry-after: 3600`），所有推理请求在请求体校验前即返回 429；真实浏览器与屏幕阅读器的人工走查同样未进行。

0.8.9：186 项 Node 回归、58 项 Python 测试、67 项自测通过。真实邮箱发送接口返回 200；实际 portable JSON 经 `/auth/me` 校验、临时导入通过。Chrome 使用模拟邮箱服务验证错误重试、保存及托管，并验证 JSON 导入响应丢失后的重试。真实邮箱验证码校验尚未完成实测；发布不等于生产服务器已升级。

0.8.8：178 项 Node 回归、57 项 Python 测试、67 项自测通过。真实 gpt-6-astra 经 bridge 验证约束计算、中文多轮历史与工具调用续答；直连与 bridge 的历史题答案及模型/档位字段一致。浏览器验证 GPT 档位保存与自动刷新保留输入。未验证生产服务器的 sub2 路由；模型字段和短题不能证明完整智力等效。

0.8.7：172 项 Node 回归、57 项 Python 测试、67 项离线自测，覆盖按账号用量隔离、累计 Token/缓存口径、断流缺失标记、并发记录与重启恢复、单价历史、CSV 公式防护和只读刷新。Chrome 手机/桌面检查覆盖局部刷新、账号切换、单价表单与 CSV 下载。用量转发测试使用本地 mock 上游验证原始回复字节；不能据此确认 Mirasim 官方扣费或补回旧版未记录的数据。

0.8.0：120 项 Node 测试（含 6 项托管账号：密钥路由、各账号独立设备签名与计数、面板托管/移出/暂停、配置写入各自文件）、67 项自测、41 项 Python 测试（含 6 项宿主机自更新：镜像内文件校验、备份与回退、语法错误拒装、失败不触碰宿主机）。桌面/手机/深色截图通过。真实多账号注册与服务器上的宿主机自更新仍需验收。

0.6.0 延续 82 项 Node 回归和 67 项自测，新增 8 项 Python 网络部署测试，覆盖接口鉴权、固定镜像摘要、部署失败回退及中断恢复。部署/回退操作由 mock 验证；GitHub Ubuntu 发布已通过测试，完成 amd64/arm64 构建与 amd64 容器离线自测，镜像支持匿名拉取。宿主机部署及生产容器升级仍需服务器验收。

0.5.0 通过 67 项自测、82 项 Node 回归；涵盖独立 OAuth profile、额度同步、DeepSeek 禁用策略、Kimi 终止帧/超时/并发限制。真实第二个 Google 账号授权和 Linux 容器运行仍需服务器验收；自动测试使用模拟 OAuth。

0.4.1 通过 67 项自测和 55 项离线回归；新增故障场景、真实控制接口结果及未验收边界见 [AUDIT.md](AUDIT.md)。

0.4.2 全量 62 项 Node 测试和 67 项自测通过，含容器初始化、配置更新、健康检查；两份模板通过官方 Compose CLI 离线校验。当前工作机没有 Docker Engine，尚未实际构建/运行容器；Linux 的文件权限、网络和真实流量仍需服务器验收。

- 离线回归包含 mock relay、上游固定密码学向量、令牌刷新、Responses 工具/压缩项、截断流与原有 session 行为。
- 0.4.0 在 Windows 使用真实账号、经桥接器直连 relay 验证：模型/额度 HTTP 200；Claude Messages、GPT Responses、Kimi Messages 返回 200 + OK；DeepSeek 仍为上游 503。未更改线上 sub2api 账号。
- 0.3.0 另在 Windows 经新版桥接器实测：`claude-haiku-4-5`、`gpt-5.6-luna`、`kimi-k3` 均返回 HTTP 200 和可见文本 OK。未修改线上账号。
- `deepseek-flash`、`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` 当前均被 Mirasim 列出，但实际请求返回 **503 no upstream available**；支持转发不代表上游当前有可用路由。
- Linux 的安装脚本已做 Bash 语法检查；**尚未在真实 Linux 服务器完成安装、Google 登录态迁移和 Mirasim 端到端验证**。提供 systemd 部署方式不等于这些外部兼容性已经确认。
- 历史短时间观察中未发现空闲保活产生模型调用；不能据此承诺长期零成本、不被回收或账号不会受限制。

## 工作方式

```text
relay 后端：调用方/sub2api → bridge:8787 → Mirasim relay
session 后端：调用方/sub2api → bridge:8787 → Mirasim 本地会话端点 → relay
```

新安装选择 relay，使用现有设备私钥和可刷新的账号凭证，不启动保活。session 模式仍拉起 `node server.cjs claude -p --verbose --input-format stream-json --output-format stream-json`，保持 stdin 打开并只使用自己创建的会话。未配置 backend 的旧安装继续使用 session。

调用方使用 `x-api-key: <bridge_secret>` 或 `Authorization: Bearer <bridge_secret>`。这同样适用于 `/__live`、`/__health`、`/__status`。随机路径前缀与会话 token 都是敏感信息，发现/观测输出仅保留路径指纹。

兼容处理会改变请求：`/v1/messages` 只对 Claude 注入 relay 强制要求的 Claude Code system 文本，并清理上游明确拒绝的字段。模型目录默认不按系列或 fable 隐藏；上游目录中的新系列会自动出现并同步到 sub2。已知暂时无容量的 DeepSeek 型号默认标为不可调度，但仍会显示在网页目录中，可在确认恢复后启用。模型名和响应模型字段原样保留；客户端 system 文本保留，但请求侧的兼容清理意味着不能承诺字节级请求相同。

**Messages 接口保留四个系列；relay 后端另提供 GPT 原生 `/v1/responses` 与 `/v1/responses/compact`。** 未实现 `/v1/chat/completions` 或不同协议间的转换。Responses 不注入 CC system，支持 SSE 和非流式 response JSON。参见 [MULTI-MODEL.md](MULTI-MODEL.md)。

独立 OAuth 登录生成各自的设备密钥，签名沿用参考协议；限流与退避用于控制负载。已有账号导出的设备密钥保持原值。

## 快速使用

```bash
node mirasim-bridge.js selftest
node --test tests/*.test.js
cp config.example.json config.json
# 按 DEPLOY.md 填可迁移凭证与分组；relay 不需要 server.cjs
node mirasim-bridge.js doctor
node mirasim-bridge.js serve
```

需要 Node ≥18；relay 模式只要求有效的 token、refresh token 和 Ed25519 设备私钥。**桌面 `mrs1:` 加密文件须先在原机导出，私有 ZIP 自动处理**。session 模式另需 `server.cjs` 和服务用户 PATH 内的 `claude`。无需为桥接器执行 `npm install`。

## 配置

新安装示例见 [config.example.json](config.example.json)，底层默认配置在 DEFAULT_CONFIG。示例选择 relay；缺少 backend 的旧配置保持 session。`config.json` 是严格 JSON，不允许注释。默认读取脚本目录的配置，`--config /absolute/config.json` 可指定其他位置；`state.json` 写入所选配置所在目录。

| 字段 | 用途 / 默认 |
|---|---|
| `backend` | `relay` 或 `session`；示例/新安装用 relay，未声明的旧配置保持 session |
| `relay.setting_json` | 可迁移凭证文件；空值使用服务用户的 `~/.mirasim/setting.json` |
| `relay.client_version` / `relay.collect` | 参考协议版本 `0.0.354` / 默认发送关闭收集信号。实测上游不校验该字段取值，签名规范才是关键，故保持现有值 |
| `listen.host` / `listen.port` | `127.0.0.1:8787`；非回环监听必须设置密钥 |
| `bridge_secret` | 调用桥接器的密钥，与 sub2api 管理 Key 不同；安装时随机生成 |
| `sub2api.base_url` | 管理 API 地址，例如 `https://sub2api.example.com` |
| `sub2api.public_base_url` | **从 sub2api 网络空间访问桥接器的地址**；空值使用 `http://127.0.0.1:8787` |
| `sub2api.admin_api_key` | 管理 Key；也支持 `sub2api.jwt`，过期需更新 |
| `sub2api.group_ids` | 已存在的 anthropic/composite 分组；本环境历史配置为 `[15]` |
| `sub2api.account_name` | 默认 `mirasim-cloud`，按名字查找并更新 |
| `sub2api.manage_existing_groups` | 默认 false，保留后台修改的既有账号分组；新账号仍使用 group_ids |
| `sub2api.concurrency` / `forward.max_concurrency` | 均默认 2。注册到 sub2api 时用两者与 `local_only` 闸门的**较小值**（`upstreamConcurrency()`），所以调高其中一个不会让 sub2api 发出超过本地上限的请求；后台保存并发后也会把该值同步回 sub2api 账号 |
| `forward.kimi_max_concurrency` | 默认 1，每个 worker 的 Kimi 并发上限 |
| `constraints.disabled_models` | 默认排除当前实测无容量的三个 DeepSeek 型号；它们仍会在目录中显示，清空数组可重新启用 |
| `constraints.kimi_default_effort` | 默认 low；保留调用方显式推理配置，空字符串关闭默认注入 |
| `quota.enabled` / `quota.sync_notes` / `quota.interval_sec` | 默认开启查询和备注同步，每 300 秒一次 |
| `diagnostics.timeout_sec` / `diagnostics.max_tokens` | bridge 检测默认 30 秒、128 token，不改变 sub2 内置测试超时 |
| `keepalive.server_cjs` | Linux 安装后为 `/opt/mirasim-bridge/server.cjs` |
| `forward.replay_buffer_mb` | 入站请求体缓冲上限默认 64 MB（1 MB = 1024² 字节），超限返回 413；后台“账号管理 → 运行设置”可按账号调整并立即生效，已有显式配置保持原值 |
| `forward.upstream_headers_timeout_ms` | 等待上游响应头最长 60 秒 |
| `forward.upstream_idle_timeout_ms` | 上游连接无活动最长 300 秒；有数据的 SSE 可持续更久 |
| `forward.log_failures` | 默认 false；开启后记录截断的错误载荷，可能含聊天内容 |
| `forward.failure_log` | `requests.log`，约 5 MB 时轮转成 `.1`；相对服务工作目录 |
| `health.interval_sec` | 30 秒；定期重新验证 sub2api 侧可达性 |
| `local_only.enabled` | 默认 false。单账号自用形态：把本地并发、后台轮询和空闲探测收窄到「一台机器一个账号」的样子。见下方说明 |
| `local_only.single_concurrency` | 默认 true；开启后同一账号同一时刻只放行一个推理请求，`/__status` 与账号摘要同时报告配置值和实际生效值 |
| `local_only.idle_probe` / `idle_liveness_sec` | 默认 true / 1800 秒；空闲期不再每 tick 探测，只有超过该时长没有任何上游交互时才发一次存活探测。已知不健康时不静默 |
| `local_only.quota_min_interval_sec` / `membership_min_interval_sec` | 默认 900 / 1800 秒；local_only 下额度与会员后台轮询的下限，已配置更长值不会被缩短 |
| `shutdown.drain_timeout_sec` | 30 秒；先摘流量、等请求结束，再关闭保活 |
| `shutdown.total_timeout_sec` | 150 秒，覆盖注册/暂停/排空的总时间；systemd 超时必须更长 |

**`local_only` 是什么、不是什么。** 它减少的是本地行为：并发数、后台轮询频率、空闲期的合成请求。上游因此看到的是这台机器真实的样子——一个账号、一个设备、一次一个请求。它**不**修改请求签名、设备标识、`client_version`、请求节奏，也不会把流量伪装成官方客户端；那属于规避上游的访问控制，本项目不提供。目标是把「看起来像多账号共用池」降回「看起来就是一个自用账号」，而不是让检测失效。

可用环境变量：`SUB2API_BASE_URL`、`SUB2API_ADMIN_API_KEY`、`MIRASIM_ACCOUNT_NAME`、`MIRASIM_LISTEN_HOST`、`MIRASIM_LISTEN_PORT`、`MIRASIM_BRIDGE_SECRET`。

## 命令和运维

| 命令 | 行为 |
|---|---|
| `doctor [--json]` | 环境、登录态、发现机制、分组和模型检查；FAIL 时退出码 1，JSON 模式同样如此 |
| `serve [--no-register]` | 保活、转发；默认还注册账号并自动管理调度 |
| `discover [--json]` | 查看进程、端口和脱敏会话信息 |
| `observe --interval 5` | 输出 JSONL 时间线，Ctrl-C 停止 |
| `models [--family gpt] [--json]` | 经桥接器列出模型，不做推理，不代表每个型号当前可用 |
| `models --check --model MODEL [--timeout-sec 30] [--json]` | 单模型真实检测；失败退出码 1，超时明确标记，不自动重试 |
| `quota [--direct] [--raw]` | relay 模式读取并汇总 `/v1/limits`；raw 输出原始响应，direct 无需启动桥接器 |
| `status` | 读取进程、上游和 sub2api 调度状态，不打印凭证、不触发推理 |
| `login --profile NAME` | 登录另一个账号并保存独立 profile，不退出原账号 |
| `accounts` | 列出独立 profile，不输出凭证 |
| `test --model MODEL [--max-tokens 128] [--timeout-sec 30]` | 默认**经桥接器**发送真实请求；显式 `--direct` 直连所选后端 |
| `groups` | 列出 sub2api 分组 |
| `register` | 注册/更新并同步模型，账号保持暂停，交给健康循环或手动 resume 恢复 |
| `pause` / `resume` | 手动改调度；resume 先验证模型同步成功 |
| `selftest` | 内置纯函数测试 |

`pause` 不会永久覆盖正在运行的健康循环；需要维护时用 `systemctl stop mirasim-bridge`。单独执行 `register` 后，正在运行的服务若已缓存旧调度状态，应重启服务重新接管。

新账号先在分组外创建，再暂停、加入目标分组和同步模型；既有账号先暂停再更新。`sync-upstream` 失败或模型为空时不得恢复。域名管理地址不代表异机，最终可达性由 sub2api 发起的同步验证。

模型同步必须包括：获取上游目录 → 保存 `credentials.model_mapping` → GET models 精确回读。0.4.3 已实现完整流程，不再把平台默认的非空模型列表误认成同步成功。

额度每 5 分钟写入账号 Notes/备注，需在 sub2 账号列表列设置中开启。DeepSeek 三个已知不可用型号默认禁用；Kimi 默认 low effort、并发 1，在默认总并发 2 下为其他模型保留容量。本轮 Kimi 实测仍在 45 秒超时，上游延迟未解决。

429/529 使用本地退避，并尊重上游 `Retry-After`；503 不自动重试。仅在仍保留采样参数且 400 明确指出采样字段时，删除这些参数重试一次，重试结果继续经过鉴权/退避处理。

## 文件与打包

- `mirasim-bridge.js`：主程序；`lib/relay.js` / `lib/responses.js`：直连及 Responses；`tests/`：离线回归。
- `install.sh` / `mirasim-bridge.service`：Linux 安装与 systemd 配置。
- `Dockerfile` / `compose*.yaml`：主账号及独立 profile 的 Docker 网络/host 网络模板；凭证只进入数据卷，不进入构建上下文。`/__live` 用于进程健康检查，`/__health` 用于上游就绪检查。
- `package.ps1`：在 Windows 生成 ZIP；包含 SHA256SUMS，并校验 ZIP 内文件内容。
- 源码包排除 config、state、运行日志和登录凭证。私有包默认只附带导出的 `private/setting.json` 与 `private/admin-key`，不依赖桌面后端；**仅用于自己的服务器，不用于公开分发**。需要 session 后端时显式添加下方打包选项。

```powershell
.\package.ps1
.\package.ps1 -IncludePrivateDeployment
.\package.ps1 -IncludePrivateDeployment -IncludeSessionBackend
```

部署不需要 Windows 的 `state.json`；账号按名字重新查找。不要把日志或私有部署包提交到 Git。

**从 0.2.0 升级：** 如果已有 config.json 显式写了 `"model_filter": "^claude-"`，安装器会保留它。请改为 `"^(claude-|gpt-|deepseek-|kimi-)"` 后重启服务，让模型重新同步。没有配置该字段时自动采用新默认值。
