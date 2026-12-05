# mirasim-bridge

把 Mirasim 的 **Claude、GPT、DeepSeek、Kimi、Gemini、Grok** 模型桥接到固定 HTTP 端口，通过标准上游账号接入原版 sub2api。当前版本 **0.11.1**，支持网页管理、网络升级接口、**多个 Mira 账号托管在同一个 bridge**（sub2api 按密钥区分）、个人/空间双账本额度备注同步、独立容器和 systemd，不需要更换 sub2api 或占用现有插件能力。

**最近变更**见 [CHANGELOG.md](CHANGELOG.md)。从 0.8.x 升到 0.9.x 前请读 [0.9.0 升级说明](docs/UPGRADE-0.9.0.md)——宿主机后台必须一起更新。GPT 接入见 [CODEX.md](docs/CODEX.md)，流式排障见 [STREAM-TROUBLESHOOTING.md](docs/STREAM-TROUBLESHOOTING.md)，用量统计见 [USAGE.md](docs/USAGE.md)，会员与窗口见 [MEMBERSHIP-WINDOWS.md](docs/MEMBERSHIP-WINDOWS.md)，空间额度/后端见 [SPACE-CREDIT.md](docs/SPACE-CREDIT.md) · [SPACE-BACKEND.md](docs/SPACE-BACKEND.md)。已不适用当前版本的旧设计与旧升级说明归档在 [docs/archive/](docs/archive/)。

**无需 SSH，在对话或 GitHub 里触发升级：**见 [REMOTE-CONTROL.md](docs/REMOTE-CONTROL.md)。服务器主动读取升级指令，无需公网管理端口。已安装的旧版部署工具需要通过云厂商网页终端/服务器面板更新一次；这里不能凭空接入一个没有远程控制通道的服务器。

专用管理后台：将宿主机 **8790** 反代为 HTTPS 域名，打开 `/panel` 可查看全部账号的调度状态与真实 Mirasim 额度、按账号暂停/恢复、模型启停/测试，使用 Google/GitHub 授权、邮箱验证码或 JSON 凭证导入添加账号（默认托管到当前 bridge），并一键升级/回退（含宿主机后台）。先通过网页终端安装一次后台，操作见 [PANEL.md](docs/PANEL.md)。8787 的单 bridge 页面仅提供部分功能。

**以后不想手动上传 ZIP：**见 [NETWORK-DEPLOY.md](docs/NETWORK-DEPLOY.md)。一次性安装宿主机部署工具后，可用带独立密钥的 HTTP 接口拉取固定发布源并更新镜像，失败尝试回退。源码与发布入口：[GitHub](https://github.com/sun20101227/mirasim-bridge) · [最新版本](https://github.com/sun20101227/mirasim-bridge/releases/latest)。服务器仍需按说明接入一次。

**已部署 0.7.x 的用户请按 [UPGRADE-0.8.0.md](docs/archive/UPGRADE-0.8.0.md) 升级**（更早版本先看 [UPGRADE-0.5.0.md](docs/UPGRADE-0.5.0.md)）。新增账号操作见 [ACCOUNTS.md](docs/ACCOUNTS.md)。

本版参考 [KIDA-MNESIA/cpa-plugin-mirasim](https://github.com/KIDA-MNESIA/cpa-plugin-mirasim) 移植了设备签名、加密元数据、票据缓存、token 刷新、GPT Responses/compact 和额度查询，见 [RELAY.md](docs/RELAY.md) 与 [许可说明](THIRD-PARTY-NOTICES.md)。

**保持原版、使用配套容器请读 [DOCKER.md](docs/DOCKER.md)**；原生 systemd 部署见 [DEPLOY.md](docs/DEPLOY.md)。变更记录见 [CHANGELOG.md](CHANGELOG.md)。[DESIGN.md](docs/DESIGN.md) 保留历史实验，运行方式与默认参数以本 README、示例配置和当前代码为准。

## 验证范围

0.9.0 本地包：237 项 Node 回归、64 项 Python 测试、68 项自测通过。新增五类长期门禁：`design-tokens`（两套主题 × 8 文字令牌 × 8 背景的对比度、主题令牌对齐）、`a11y-static`（caption/scope、控件 label、跳转链接、禁止阻塞对话框、主题与 hash 路由）、`panel-assets`（每个注册资源真实存在以防打包漏文件、304、gzip）、`reauth`（永久拒绝与临时失败的区分、重新登录只换凭证）、`docker-context`（沿真实 require 图校验 `.dockerignore` 白名单，防止镜像缺模块）。对 `relay.mirasim.ai` 的实测确认：控制接口（`/v1/models`、`/v1/limits`、`/v1/model-roster`）不校验请求签名，`/v1/device/session` 校验；`/v1/chat/completions` 是真实路由（封装请求得 429，伪路径得 404 `not an endpoint on this router`）；未封装的裸签名会被判 `client_outdated`。**未验证**：`adaptive_effort` 的 `thinking.type=adaptive` 线格式与 `/v1/chat/completions` 的真实推理响应——账号共享额度用尽（`credit_exhausted_shared`，`retry-after: 3600`），所有推理请求在请求体校验前即返回 429；真实浏览器与屏幕阅读器的人工走查同样未进行。

0.8.9：186 项 Node 回归、58 项 Python 测试、67 项自测通过。真实邮箱发送接口返回 200；实际 portable JSON 经 `/auth/me` 校验、临时导入通过。Chrome 使用模拟邮箱服务验证错误重试、保存及托管，并验证 JSON 导入响应丢失后的重试。真实邮箱验证码校验尚未完成实测；发布不等于生产服务器已升级。

0.8.8：178 项 Node 回归、57 项 Python 测试、67 项自测通过。真实 gpt-6-astra 经 bridge 验证约束计算、中文多轮历史与工具调用续答；直连与 bridge 的历史题答案及模型/档位字段一致。浏览器验证 GPT 档位保存与自动刷新保留输入。未验证生产服务器的 sub2 路由；模型字段和短题不能证明完整智力等效。

0.8.7：172 项 Node 回归、57 项 Python 测试、67 项离线自测，覆盖按账号用量隔离、累计 Token/缓存口径、断流缺失标记、并发记录与重启恢复、单价历史、CSV 公式防护和只读刷新。Chrome 手机/桌面检查覆盖局部刷新、账号切换、单价表单与 CSV 下载。用量转发测试使用本地 mock 上游验证原始回复字节；不能据此确认 Mirasim 官方扣费或补回旧版未记录的数据。

0.8.0：120 项 Node 测试（含 6 项托管账号：密钥路由、各账号独立设备签名与计数、面板托管/移出/暂停、配置写入各自文件）、67 项自测、41 项 Python 测试（含 6 项宿主机自更新：镜像内文件校验、备份与回退、语法错误拒装、失败不触碰宿主机）。桌面/手机/深色截图通过。真实多账号注册与服务器上的宿主机自更新仍需验收。

0.6.0 延续 82 项 Node 回归和 67 项自测，新增 8 项 Python 网络部署测试，覆盖接口鉴权、固定镜像摘要、部署失败回退及中断恢复。部署/回退操作由 mock 验证；GitHub Ubuntu 发布已通过测试，完成 amd64/arm64 构建与 amd64 容器离线自测，镜像支持匿名拉取。宿主机部署及生产容器升级仍需服务器验收。

0.5.0 通过 67 项自测、82 项 Node 回归；涵盖独立 OAuth profile、额度同步、DeepSeek 禁用策略、Kimi 终止帧/超时/并发限制。真实第二个 Google 账号授权和 Linux 容器运行仍需服务器验收；自动测试使用模拟 OAuth。

0.4.1 通过 67 项自测和 55 项离线回归；新增故障场景、真实控制接口结果及未验收边界见 [AUDIT.md](docs/AUDIT.md)。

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

relay 后端支持 `/v1/messages`、`/v1/responses`、`/v1/responses/compact` 和 `/v1/chat/completions`。Claude、DeepSeek、GLM、Kimi 的 Chat Completions 和 Responses 请求会转译为 Messages，支持流式与非流式返回。转译路径需要客户端发送完整上下文。`previous_response_id`、`conversation` 和结构化输出要求会收到 400。Claude 的 Messages 请求会补充上游需要的 Claude Code system 文本。

转译请求遇到上游 `404 model_unavailable` 时，会依次尝试补齐 adaptive thinking、将输出预算降到 8192、移除推理配置，并跳过不适用的步骤。桥接器在成功响应的 `X-Mirasim-Bridge-Fallback` 响应头列出应用的步骤。dsh 报告可用账号均被限流时，可在 sub2api 运维中检查该模型最近一次上游失败。上游 404 也可能触发账号对单个模型的冷却。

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

需要 Node ≥ 18（`relay` / `session` 后端）；`space` 后端使用内置 `WebSocket`，需要 **Node ≥ 22**（官方 Docker 镜像已使用 Node 22）。relay 模式只要求有效的 token、refresh token 和 Ed25519 设备私钥。**桌面 `mrs1:` 加密文件须先在原机导出，私有 ZIP 自动处理**。session 模式另需 `server.cjs` 和服务用户 PATH 内的 `claude`。无需为桥接器执行 `npm install`。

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
| `forward.queue_wait_ms` | 默认 2000。并发满时新请求最多排队这么久等名额，名额按到达顺序交接；等不到仍回 503 让 sub2api 换号。`0` = 满了立即拒绝（旧行为） |
| `constraints.disabled_models` | 默认空数组。可列出要禁用的模型 |
| `constraints.translation_fallbacks` | 默认 `["adaptive-thinking", "max-tokens-8192", "remove-reasoning"]`。OpenAI→Messages 转译遇上游 `404 model_unavailable` 时依次尝试的降级步骤；`max-tokens-8192` 会截断长输出、`remove-reasoning` 会关掉推理，命中的步骤写进 `X-Mirasim-Bridge-Fallback` 响应头。`[]` 关闭降级，404 原样返回 |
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
| `health.min_dwell_sec` | 默认 60 秒，暂停/恢复之间的最短间隔。账号在恢复后 10 分钟内又被暂停，算一次“反复”，下次恢复前要保持健康的时间翻倍（最长 30 分钟）；连续健康 30 分钟后清零。暂停本身不受影响 |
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
| `register` | 注册或更新账号。启用 sync_models 时同步模型 |
| `pause` / `resume` | 手动改调度。启用 sync_models 时，resume 先验证模型同步 |
| `selftest` | 内置纯函数测试 |

`pause` 不会永久覆盖正在运行的健康循环；需要维护时用 `systemctl stop mirasim-bridge`。单独执行 `register` 后，正在运行的服务若已缓存旧调度状态，应重启服务重新接管。

默认 `sub2api.sync_models: false`，保留 sub2api 已配置的模型映射。开启后，模型同步会获取上游目录、保存 `credentials.model_mapping` 并精确回读验证。开启同步时，桥接器会在更新既有账号前暂停调度。

额度每 5 分钟写入账号备注，需在 sub2 账号列表列设置中开启。Kimi 默认使用 low effort，默认并发上限为 1。

默认关闭桥接器本地退避。开启 `backoff.enabled` 后，桥接器依据上游 429 或 529 响应和 `Retry-After` 计算等待时间。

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
