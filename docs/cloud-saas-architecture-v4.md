# OpenTV 云端部署与演进式多租户 SaaS 技术架构方案（v4 交叉审计收敛定稿版）

- **文档版本**：`v4.0`（在 `v3` 基础上经二次源码穿透交叉审计收敛定稿）
- **修订日期**：`2026-12-27`
- **审查基线**：分支 `main` @ Commit `6db477ca74c847bf9bda3552d25ed50a4f4671d5`（本地 `HEAD` 与 `origin/main` 一致）
- **演进说明**：经 `v1 → v2 → v3 → v4` 多轮代码实证交叉审计收敛定稿（过程草稿 `v1`–`v3` 已清理，核心修订记录已保留于下方 Changelog）
- **当前状态**：✅ 施工级定稿蓝图（全部决策已拍板：`D1 = 方案 A`、`D2 = 方案 A`；完整吸收 `v3` 有效加固并闭环全部 5 项 P0 与 4 项 P1，可直接进入 M1 → M4 实施）
- **证据边界**：
  - **已实测 / 源码实证**：`ServerOptions`、`request-guard.ts`、`renderer-policy.ts`、`http-shutdown.ts`、`HttpJobs`、`WorkflowExecutor`、`ProjectStore`、`archive.ts`、`archive-upload.ts`、`ProviderStore`、`aiapbot*.ts`、`shared/aiapbot-models.ts`、`web/src/api/{client,remake,interactive,transport,job-poll}.ts`、`.oxlintrc.json`、`node_modules/@opendesignai/harness/presets/*`、`tsconfig.server.json`、`desktop/scripts/{build.mjs,licenses.mjs,budgets.cjs}`；
  - **待目标环境核对**：生产主机 CPU/RAM/SSD 容量、阿里云 OSS / 腾讯云 COS 桶签名/Range/CORS 实配、宿主机现有 Nginx / 云 SLB 转发头策略、SMTP 发信配额与版本化人民币价目表运营审批。

---

## 版本修订记录 (Changelog: v3 → v4)

> 注：`v3` 相对 `v2` 补充的有效加固——包括 `assets-index.json` 精确文件名、`opentv-native` 服务端会话/执行层锁死、`quota_days` + `charge_operations` + `asset_versions` 状态机、`scripts/local-h3/*` 与 `mcp/turn-bridge.ts` 镜像静态依赖拷贝、容器内 `0.0.0.0:41730` 与宿主 `127.0.0.1:41730` 区分、Nginx `513m` ZIP 导入上限、`ProviderService` 模型缓存租户分区及 `useAppStore` 本地草稿按 `user.id + workspace.id` 隔离——经核查全部成立，**在 `v4` 中 100% 完整保留**。下表仅列出 `v3` 自身存在的事实冲突与修正：

| 级别 | `v3` 中的故障假设与反例 | 代码实证依据 (`文件:行号`) | `v4` 融合修正方案 |
| :--- | :--- | :--- | :--- |
| **P0-1** | `v3` §9.1 规定「云入口对可收费或创建类请求要求 `Idempotency-Key`，**缺失返回 `400`**」，但仅计划改 `client.ts` 的 `requestJob/pollJob` | 1. 新建项目 `api.createProject` 走普通 `request('/projects')`（`web/src/api/client.ts:367-370`），不走 `requestJob`；<br/>2. 翻拍全套收费拆解/编剧/生图/建项在 `web/src/api/remake.ts:144-180` 自建了独立 `fetch` 与 `XMLHttpRequest` 上传，完全绕过 `client.ts`；<br/>3. 订单恢复（`server/index.ts:1396-1398`）、交互剧（`web/src/api/interactive.ts:50`）与进程内 `pi-embedded` 工具（`server/agents/pi-tools.ts:16`）均无该请求头，上线即全报 `400` | **兼容幂等策略**：`requestJob/pollJob` 自动注入客户端 `Idempotency-Key` 支持断网安全重放；对未携带该头的合法已认证同源请求，网关自动生成单次 `srv_<uuid>` 作为 `submission_key`（**绝不因缺头返回 `400`**）；进程内 `pi-embedded` 工具按 `(sessionId, turnId, toolCallId)` 派生确定性幂等键 |
| **P0-2** | `v3` §9.1–§9.2 存在双重并发死锁：① 未改造 `HttpJobs.hasCapacityFor` 导致排队任务直接占满 `24/32` 内存池触发跨租户 `429`；② 规定「待核对外部订单保留 `reconciling` 并发槽占用」锁死空间 | 1. `server/workflows/http-jobs.ts:247-265` 在 `setImmediate(execute)` **之前**即检查 `activeNodes < 24 && active < 32` 并加入 `this.active`；24 个排队等待槽位的请求会直接令第 25 个其他租户请求被 `429` 拒绝；<br/>2. 视频轮询超时（`VideoPendingError` → `waiting`，`http-jobs.ts:352`）或对账 `unknown` 时本地已无线程/连接消耗；若保留 `work_units(reconciling)` 占槽，单空间（`max_concurrent=2`）遇 **2 笔**超时视频即永久锁死整个空间 | 1. 注入 `scheduler` 时，`HttpJobs` 入口切换为云端排队容量门禁（默认全局 `256`、单空间 `32`），避免排队期耗尽桌面 `24/32` 槽位；<br/>2. **严格解耦「执行槽位租约（`work_units`）」与「资金预留冻结（`charge_operations`）」**：本地轮询退出转入 `waiting` / `unknown` 时立即释放 `work_units` 并发槽，仅保留账本 `reserved_micro` 冻结直至后台恢复对账终结 |
| **P0-3** | `v3` §11.2 将 PG 容器设为 `POSTGRES_USER: opentv_bootstrap`，但 `.env.cloud` 用 `opentv` 连接且无建角色脚本与自动迁移编排，`docker compose up` 必报 `role "opentv" does not exist` 秒崩 | 官方 `postgres:16-alpine` 仅创建 `POSTGRES_USER` 单一角色，且 PG 15+ 默认无 `public` Schema `CREATE` 权限；`v3` §11.2 既无 `/docker-entrypoint-initdb.d/` 脚本也无 Compose `migrate` 服务 | 新增挂载 `docker/postgres-init/00-roles.sh` 自动创建最小权限运行角色 `opentv`（限制 `quota_ledger` 仅 `SELECT, INSERT`），并在 `docker-compose.cloud.yml` 增加一次性 `opentv-migrate` 服务（`service_completed_successfully`）用 `opentv_bootstrap` 跑完迁移后再启动 `opentv-cloud` |
| **P0-4** | `v3` 在 `cloud/auth/pages.ts` 直出双语中文 HTML、在 `cloud/` 用 `fetch` 与 `/api/...` 字面量，直接触犯仓库 `.oxlintrc.json` 全仓规则导致 `npm run verify` 失败 | `.oxlintrc.json:1-94` 与 `@opendesignai/harness/presets/rules/base.json` 对全仓 `.ts/.mjs` 强制启用 `od/no-cjk-literal`、`od/no-raw-fetch`、`od/no-api-path-literal`、`od/no-process-env`，禁止 `eslint-disable od/*`，且 `AGENTS.md` 禁止扩大 `oxlint-suppressions.json` | 1. `cloud/auth/locales/{zh,en}.json` 存放认证页双语文案（`.json` 不触发 `od/no-cjk-literal`），`cloud/**/*.ts` 保持零 CJK 字面量；<br/>2. `cloud/storage/s3-client.ts` 统一用 `undici.request` / `Pool` 替代裸 `fetch`；<br/>3. API 路径统一由 `standaloneApiPrefix` 拼接，环境仅在 `cloud/entry.ts` / `admin-cli.ts` 入口注入，确保 `oxlint-suppressions.json` **零增长**通过 `npm run verify` |
| **P0-5** | `v3` §6.2 与 `D3` 设定「无上游 CNY 权威报价即拒绝付费提交」，在当前 Aiapbot 接口形态下会锁死除超分外的文本/生图/常规视频/音频全模态 | `shared/aiapbot-models.ts:20-24,705-780` 与 `server/providers/aiapbot.ts:779-793` 显示：仅视频（如 `video_enhance`）具备 `/v1/video/generations/preflight`，而 LLM、生图、TTS/音乐均无通用 `/preflight` 且 `aiapbot.ts` 固定 `estimatedCostUsd: 0` | 固化**「版本化本地 CNY 封顶价目表（`cloud/billing/tariffs.json`）+ 上游 Preflight/账单回执优先覆盖」双轨计价机制**：有上游 `preflight` 取上游 `reserve_amount`，其余模态按经审批的本地版本化单价×输入/时长/最大 Token 上限精确预留，终态优先取上游实收字段、无则按实际交付规格确定性结算，消除 `D3` 上线死锁 |
| **P1-1** | `v3` §4.1 `users.default_ws_id` 与 `workspaces.owner_user_id` 双向无级联外键环导致删测试用户报错 | `v3` §4.0 & §4.1 两列互指且无 `ON DELETE SET NULL` | `users.default_ws_id` 明确加 `ON DELETE SET NULL` |
| **P1-2** | `v3` §8 & §10.2 规定「仅云模式允许前端上传 200 MiB 视频，本地维持 50 MiB」，人为阉割本地桌面端 200 MiB 视频超分且增加分支复杂度 | `shared/aiapbot-models.ts:11`（`AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES = 200 MiB`）在桌面本地版同样生效；`HomeView.tsx:472` 与 `AgentPanel.tsx:896` 当前卡死 50 MiB 本就是遗留不一致 | 前后端流式接收（`receiveUploadStream`）与按模态分级限制（视频 `200 MiB` / 非视频 `50 MiB`）在**本地桌面与云端统一开启**（宿主 `isApiMounted()` 模式保持宿主策略） |
| **P1-3** | `v3` §7.2 默认 `OPENTV_S3_REDIRECT_READS=0` 让单云主机小带宽硬扛多用户视频拖动流量 | 国内单机云主机常见出网带宽仅 `5–10 Mbps`，多用户同源 `206` 视频拖动极易占满带宽拖垮 API/SSE | 支持 `OPENTV_S3_REDIRECT_READS=auto`（默认）：启动或管理命令实测桶签名 URL + `Origin` CORS 头通过即自动启用 `302` 卸载带宽，探测失败自动回退同源流并输出 `WARN` |
| **P1-4** | `v3` §11.1 `Dockerfile` 未包含官方示例媒体目录（致预览路由 `404`），且 `cloud/tsconfig.json` 缺跨级 `typeRoots` | `server/example-previews.ts:24` 与 `server/interactive/video-synth.ts:449` 读取 `examples/short-drama-neon-rain` 与 `examples/comic-drama-cyber-changan` | `Dockerfile` 精确拷贝上述两个受控示例子目录（`.dockerignore` 排除未跟踪脏文件）；`cloud/tsconfig.json` 显式声明 `typeRoots: ["../node_modules/@types", "./node_modules/@types"]` |

---

## 目录

1. [背景、需求对齐基线与非目标](#1-背景需求对齐基线与非目标)
2. [现有代码库真实接缝、安全盲区与工程红线审计](#2-现有代码库真实接缝安全盲区与工程红线审计)
3. [整体分层架构、独立包隔离、Harness 合规与同进程网关拓扑](#3-整体分层架构独立包隔离harness-合规与同进程网关拓扑)
4. [PostgreSQL 控制面数据模型（完整 DDL、角色权限与索引契约）](#4-postgresql-控制面数据模型完整-ddl角色权限与索引契约)
5. [认证、邀约注册、路由防火墙与同步授权模型](#5-认证邀约注册路由防火墙与同步授权模型)
6. [MaaS 子 Key 池（含 `draining` 轮换）与双轨计价两阶段额度账本](#6-maas-子-key-池含-draining-轮换与双轨计价两阶段额度账本)
7. [多租户项目目录隔离、清单驱动 S3 读写穿透与 CSP/分流契约](#7-多租户项目目录隔离清单驱动-s3-读写穿透与-csp分流契约)
8. [前后端协同大视频全链路流式改造（控制 RSS 与堆峰值）](#8-前后端协同大视频全链路流式改造控制-rss-与堆峰值)
9. [`HttpJobs` 融合式 PG 调度器、租约与资金解耦及崩溃恢复矩阵](#9-httpjobs-融合式-pg-调度器租约与资金解耦及崩溃恢复矩阵)
10. [前端最小侵入适配、草稿隔离、200MiB 上传分级与打包预算合规](#10-前端最小侵入适配草稿隔离200mib-上传分级与打包预算合规)
11. [Docker Compose（含角色初始化与自动迁移）+ Nginx 部署与管理员 CLI](#11-docker-compose含角色初始化与自动迁移-nginx-部署与管理员-cli)
12. [安全红线、回滚降级预案、分期切片（M1–M4）与最小反例验收标准](#12-安全红线回滚降级预案分期切片m1m4与最小反例验收标准)


---

## 1. 背景、需求对齐基线与非目标

OpenTV 当前是面向本地创作者（Local-First）设计的无限画布 AI 短剧/漫剧工作台。现需在不破坏桌面本地版与离线工具链的前提下，采用**演进式模块化单体**架构落地公网服务：
- **Phase 1（当前单实例云主机）**：直接公网开放给**邀约制外部种子客户**试用，验证 SaaS 核心闭环；从 Day 1 具备多租户数据与配置隔离、远程命令执行（RCE）封堵、对象存储、大视频流式防 OOM、持久化任务恢复与成本防刷止损能力。
- **Phase 2（公网多用户 SaaS）**：通过迁移数据、验证一致性并替换适配器（托管 RDS、浏览器预签名直传 + CDN、拆出独立 Worker 容器、开放 PAT 鉴权 MCP 与在线支付），平滑水平扩展，零推翻重写。

### 1.1 五轮对齐需求与阶段边界（SSOT）

| 领域 | Phase 1 锁定方案 | Phase 2 演进路径 |
| :--- | :--- | :--- |
| **目标用户** | 公网域名开放给少量外部种子客户（**邀请码注册**） | 开放自助注册 / 商业化订阅与充值 |
| **租户模型** | 默认创建**个人 Workspace**，表结构原生预留团队/组织 Workspace 与成员角色 | 开放团队空间创建、成员邀请、RBAC 与共享配额 |
| **宿主耦合** | **独立轻量云网关子包**（`cloud/`）同进程包裹 `createServer`，保持 `/api` 兼容 | 按需横向扩展网关/API 实例与独立 Worker 进程 |
| **认证机制** | 网关自管**邮箱 + 密码 / 邮箱验证码 + 邀请码**，HttpOnly Session Cookie | 扩展 OAuth2 / 企业 SSO，前端增加多空间切换器 |
| **AI Key 归属** | 每 Workspace 绑定独立加密 **MaaS 子 Key**（因 MaaS 暂无自动签发 API，采用**预置子 Key 池自动分配 + `draining` 轮换兼容 + 可插拔 `MaasSubKeyProvisioner`**） | MaaS 开放管理 API 后切换为实时自动签发/吊销子 Key |
| **配额与防刷** | 网关侧**双轨计价（版本化 CNY 价目表 + 上游 Preflight/实收覆盖）两阶段额度账本**（`RESERVE → SETTLE / RELEASE`）+ 按业务日限额 + 并发硬上限 | 对接微信/支付宝/Stripe 充值闭环与套餐阶梯计费 |
| **控制面 DB** | 单机 Docker **PostgreSQL 16**（用户、会话、邀请码、空间、项目索引、子 Key 池、按日账本、操作记录、资产版本、队列与租户偏好） | 验证迁移后切换至阿里云 RDS / 腾讯云 Postgres |
| **项目元数据** | `ProjectStore` 按 `workspaces/<tenantWorkspaceId>/<projectId>` 目录隔离 + PG 存归属索引，抽离 `ProjectMetaRepository` 接口 | 项目/画布 JSON 平滑迁入 PG + 对象存储快照 |
| **媒体资产** | 抽离 `AssetStorage` 接口，Phase 1 直连 **S3 兼容对象存储（阿里云 OSS / COS）** + 清单驱动（`asset_versions`）本地受限读写穿透缓存 + CSP 协同 | 浏览器预签名直传 OSS + CDN 签名 URL 分发 |
| **大视频内存** | **桌面与云端统一放开视频至 200 MiB + 复用 `archive-upload.ts`（`busboy` 原生流迭代）+ `fs.openAsBlob` + `safeDownloadToFile` 文件消费闭环** | 大文件数据流完全绕过 Node API 进程 |
| **任务与并发** | **向 `HttpJobs` 注入基于 PostgreSQL `SKIP LOCKED` 的 `JobSchedulerAdapter`** + **执行槽位与账单冻结解耦** + **全局 FFmpeg / 单 Workspace 双层信号量排队** | 拆出独立 Worker 容器集群 + PG `LISTEN/NOTIFY` 桥接 SSE |
| **Agent / MCP** | 固定策略关闭三项本地开关 + 网关 `CloudRoutePolicy` 路由防火墙 + 服务端锁死 `opentv-native` 内置 `pi` Agent；**硬禁用 `/api/agents*`、`/api/voice-companion/*`、`/api/local-h3/*`、本机路径与公网 `/mcp`** | 基于用户专属 PAT Token 开放租户级远程 `/mcp` |
| **运维与部署** | **Docker Compose（内置角色初始化脚本 + `opentv-migrate` 前置迁移）+ 宿主机现有 Nginx / 云 SLB**（容器监听 `0.0.0.0:41730`，仅向宿主 `127.0.0.1:41730` 发布）+ 国内 S3/SMTP + JSON 脱敏日志 + 管理员 CLI | 接入集中日志/Prometheus 指标与轻量运营后台 |
| **桌面端关系** | **Electron 桌面本地版 100% 兼容零回归**（根 `package-lock.json` 零新增生产依赖，`oxlint-suppressions.json` 零增长，桌面纯本地免登录运行） | 可选支持桌面端连接远端云工作区 |

### 1.2 Phase 1 明确非目标（Non-Goals）

1. **不做** Kubernetes / 微服务拆分 / Redis 集群引入；
2. **不做** 在线支付网关（微信/支付宝/Stripe）对接与重型 `/admin` 前端管理后台；
3. **不做** 多人同一画布的毫秒级 CRDT 协同光标编辑（Phase 1 以项目级乐观锁 `expectedRevision` 与文件锁串行写入为准）；
4. **不暴露** 未鉴权公网 `/mcp`、宿主机 CLI Agent 自动探测/自定义二进制注册（`/api/agents/custom`）、外部 CLI Agent 显式路由、本地语音大模型下载（`/api/voice-companion/local-models/*`）与任意宿主机绝对路径读取。

---

## 2. 现有代码库真实接缝、安全盲区与工程红线审计

基于 `main @ 6db477ca` 源码穿透核查，施工方案必须精确命中并闭环以下 9 处实情：

1. **`ServerOptions` 宿主接缝与三层逃逸风险（`server/index.ts:320-345, 2670-2685`、`server/agents/runtime.ts:1605, 3939-3942`）**：
   - `server/request-guard.ts:137-157` 在 `hosted = true` 下对 `GET/HEAD` 直接放行，只对写请求做来源检查；因此读权限必须全部由云网关会话与授权中间件承担。
   - `server/index.ts:326` 在传入 `canAccessProject` 时强制令 `runtime = undefined`，丢弃 `options.runtimeConfig` 并回退到 `defaultRuntimeConfig`（`server/routes/maas-guards.ts:5-10`），令 `autoDetect()` 恒为 `true`，使 `POST /api/agents/custom` 可保存任意自定义二进制命令；同时即使关闭自动探测，`server/agents/runtime.ts:1605,1671-1673,3939-3942` 仍允许请求显式指定外部 CLI `agentId` 执行，因此必须在服务端强制收口至 `NATIVE_AGENT_ID = 'opentv-native'`。
   - 此外，`/api/settings`（`L2537`）、`/api/templates`（`L2134-2152`）、`/api/diagnostics/export`（`L2637`）、`/api/voice-companion/*`（`L3404`）均操作单机共享全局状态。
2. **CSP `connect-src` 与 S3 `302` 预签名跳转冲突（`server/renderer-policy.ts:34-36`）**：
   - `rendererPolicy()` 虽放开 `img-src https:` 与 `media-src https:`，但 `connect-src` 白名单不含 OSS/COS 域名；`web/src/api/client.ts:566-573` 的 `HEAD` 探活、3D 模型/贴图加载与波形读取经 `fetch()` 触发 `302` 时会撞 `connect-src` 拦截（宿主模式 `transport.ts:127` 更设置了 `redirect: 'error'`）。
3. **前端请求协议分裂与 `HttpJobs` 容量锁死风险（`web/src/api/{client,remake,interactive}.ts`、`server/workflows/http-jobs.ts:247-315`）**：
   - `api.createProject`（`client.ts:367`）、订单恢复（`server/index.ts:1396-1398`）、交互剧（`interactive.ts:50`）、翻拍全套接口（`remake.ts:144-180` 自建 `fetch`/`XHR`）及进程内 `pi-embedded` 工具（`pi-tools.ts:16`）**均不经过 `requestJob/pollJob`**——网关绝不可因缺少 `Idempotency-Key` 头而拒返 `400`。
   - `HttpJobs.run`（`http-jobs.ts:247-265`）在 `setImmediate` 之前即按内存 `activeNodes < 24 && active < 32` 拦截并占用计数；且 `server/index.ts:3020-3024` 在 `prepareReceipt` 钩子内即提前启动 `agentRuntime.startMessage`，必须统一收归云端有界排队限额与受控派发。
4. **`ProviderService` 缓存隔离、Aiapbot 零估价现状与 `VideoOrder` 语义（`server/providers/store.ts:727,1330-1402,2839`、`aiapbot.ts:779-793`）**：
   - `ProviderService` 内部读取全局设置、维护共享目录缓存，且 `aiapbot.ts` 当前在文本/图像/视频均返回 `estimatedCostUsd: 0`、`shared/aiapbot-models.ts:20-24` 仅视频超分具备 `/v1/video/generations/preflight` 实时 CNY 询价——因此必须采用**版本化本地 CNY 封顶价目表 + 上游 Preflight/实收覆盖**双轨计价。
   - `VideoOrder.workspaceId` 固定写入 `'aiapbot'`，云端租户 ID 严格命名为 `tenantWorkspaceId` / `workspace_id`；`aiapbot-video-recovery.ts:27` 与 `aiapbot-images.ts:49` 强校验 `accountHash`，轮换子 Key 必须保留 `draining` 态供在途订单恢复。
5. **项目初始化提交时序、真实文件名 `assets-index.json` 与目录枚举/归档耦合（`server/projects/store.ts:448-464,573-676,1517-1524`、`archive.ts:131-147,438-439,636-685`）**：
   - 真实资产清单文件名为 `assets-index.json`（连字符）；`withProjectCreation` 失败时会清理目录（`tests/project-hosted-isolation.test.ts:62-86`），项目归属必须在初始化成功并提交事务后发布。
   - `readProjectAssets`、`archive.ts` 导入导出与 `saveAsset*`/`deleteAsset` 涉及目录枚举与写前路径校验，S3 存储必须由 PG `asset_versions` 清单驱动，杜绝写/删前误回源及导出静默缺文件。
6. **前后端 50 MiB 硬限与大文件全链路流式改造（`server/projects/archive-upload.ts:23-72`、`aiapbot.ts:313-358`、`executor.ts:1988-1998`、`composerFiles.ts:4`）**：
   - 复用 `archive-upload.ts` 的 `incoming.iterator({ destroyOnReturn: false })` + `busboy` 规避 Hono WebStream 逐字节背压退化；前后端统一放开视频至 `200 MiB`（匹配 `shared/aiapbot-models.ts:11`）；并贯通 `openAsBlob`、`safeDownloadToFile` 及 `executor.ts` 文件输出消费者。
7. **`.oxlintrc.json` 全仓强制规则约束（`.oxlintrc.json:1-94`、`@opendesignai/harness/presets/rules/base.json`）**：
   - `oxlint` 扫描仓库全部 `.ts/.mjs`（含 `cloud/**/*.ts`），强制开启 `od/no-cjk-literal`、`od/no-raw-fetch`、`od/no-api-path-literal`、`od/no-process-env` 且禁 `eslint-disable od/*`，CI 禁止扩大 `oxlint-suppressions.json`。因此 `cloud/` 文案放 `.json` 字典、S3 走 `undici.request`、路径拼 `standaloneApiPrefix`、环境通过参数注入。
8. **桌面端许可证扫描、静态依赖拷贝与包体积预算（`desktop/scripts/{build.mjs,licenses.mjs,budgets.cjs}`）**：
   - `licenses.mjs:69-99` 扫描根与桌面 `package-lock.json` 全部生产依赖；独立 `cloud/package.json` 彻底隔离 `pg`。同时 `server/index.ts:146` → `local-video.ts:9` 静态导入 `scripts/local-h3/{weights.mjs,fl2va.json,h3-ncnn.json}`，`hermes-session.ts:7` 导入 `mcp/turn-bridge.ts`，`example-previews.ts:24` 读取 `examples/` 官方子目录，Docker 运行层必须全部补齐。
9. **`od-harness` 超大文件行数冻结红线**：
   - `server/index.ts`（3727L）、`server/projects/store.ts`（2131L）、`server/providers/store.ts`（3592L）、`server/workflows/executor.ts`（4615L）净行数均**只减不增**；通过抽离 `server/routes/asset-upload.ts` 等模块腾出净负行数再植入薄钩子。

---

## 3. 整体分层架构、独立包隔离、Harness 合规与同进程网关拓扑

### 3.1 目录与依赖隔离布局（仿照 `desktop/` 与 `packages/opentv/`）

```text
opentv/
├── package.json                  # 根包：零新增云端第三方生产依赖（100% 保护 desktop 构建与 licenses.mjs）
├── cloud/                        # 新增：独立云端网关与控制面子包（自有 package.json & package-lock.json）
│   ├── package.json              # 仅含 dependencies: { "pg" }，devDependencies: { "@types/pg" }
│   ├── tsconfig.json             # extends ../tsconfig.server.json，显式声明 typeRoots 覆盖根与子包 @types
│   ├── entry.ts                  # 云端生产启动入口（容器内监听 0.0.0.0:41730，读 env 后向下注入）
│   ├── admin-cli.ts              # 管理员运维 CLI（migrate、子 Key 池、邀请码、配额、用户冻结、对账巡检）
│   ├── config.ts                 # 校验 env 参数（OPENTV_MASTER_KEY / DATABASE_URL / S3 / SMTP / BILLING_TZ）
│   ├── route-policy.ts           # CloudRoutePolicy 路由防火墙（白名单转发 + /api/settings PG 虚拟化）
│   ├── auth/
│   │   ├── locales/{en,zh}.json  # 认证页双语文案 JSON（零触发 od/no-cjk-literal）
│   │   ├── pages.ts              # 轻量 SSR 登录/注册页渲染器（零增加 web/dist entryJs/entryCss）
│   │   └── service.ts            # Scrypt 密码、原生 TLS SMTP 验证码、邀请码单事务、Session 管理
│   ├── keys/                     # AES-256-GCM 子 Key 池（含 draining 轮换态）与 MaasSubKeyProvisioner
│   ├── billing/
│   │   ├── tariffs.json          # 版本化 CNY 封顶价目表（运营可审计调整，消除非超分模态计价阻塞）
│   │   ├── quote.ts              # 双轨报价器（上游 Preflight 优先 + 版本化本地 CNY 封顶价目表）
│   │   └── ledger.ts             # 按业务日两阶段 QuotaLedger（RESERVE -> SETTLE / RELEASE）
│   ├── storage/                  # undici.request 纯 Node SigV4 S3 客户端 + 清单驱动 LRU 读写穿透适配器
│   ├── queue/                    # JobSchedulerAdapter（HttpJobs 融合调度 + work_units 租约 + 崩溃恢复）
│   ├── migrations/               # 001_init.sql 版本化迁移脚本（由 opentv-migrate / admin-cli migrate 执行）
│   └── tests/                    # 真实隔离 PG16 并发、跨租户与崩溃注入测试集
├── server/
│   ├── cloud-contracts.ts        # 纯 TS 接口定义（零外部 import，供 ServerOptions / ProjectStore / HttpJobs 引用）
│   ├── routes/asset-upload.ts    # 从 server/index.ts 抽出的流式上传处理器（为 index.ts 腾出净负行数）
│   └── index.ts                  # 桌面与云端共用核心工厂 createServer()
└── docker/
    ├── Dockerfile                # 多阶段镜像（补齐 scripts/local-h3、mcp/turn-bridge.ts 与官方示例子目录）
    ├── postgres-init/00-roles.sh # PG 首次初始化建最小权限运行角色 opentv 及权限隔离脚本
    ├── docker-compose.cloud.yml  # postgres -> opentv-migrate (一次性迁移) -> opentv-cloud (127.0.0.1:41730)
    └── nginx.opentv.conf.example # 宿主机 Nginx / SLB 反代流式、513m ZIP 与 SSE 配置模板
```

### 3.2 `.oxlintrc.json` 与 `cloud/tsconfig.json` 零违规规范

1. **零 CJK 字面量**：`cloud/**/*.ts` 严禁出现中文字符字面量，登录页与提示双语文案一律置于 `cloud/auth/locales/{en,zh}.json`（JSON 不受 `od/no-cjk-literal` 约束）；
2. **零裸 `fetch`**：`cloud/storage/s3-client.ts` 与探活器统一使用仓库根已安装的 `undici`（`request` / `Pool`），严禁调用全局 `fetch()`，避免触发 `od/no-raw-fetch`；
3. **零硬编码 `/api/...` 字面量与裸 `process.env`**：所有 API 路由模式基于 `standaloneApiPrefix`（`shared/api-prefix.ts`）组合；除 `cloud/entry.ts` 与 `cloud/admin-cli.ts` 入口文件统一读取一次注入 `env` 外，其余全部 `cloud/**/*.ts` 模块均通过参数接收 `env`；
4. **跨级类型解析**：`cloud/tsconfig.json` 继承 `../tsconfig.server.json`，配置 `"typeRoots": ["../node_modules/@types", "./node_modules/@types"]` 与 `"include": ["./**/*.ts"]`，确保 `npm --prefix cloud run typecheck` 同时解析根 `@types/node` 与子包 `@types/pg`，且 `server/` 严禁反向导入 `cloud/`。

### 3.3 同进程零拷贝包裹拓扑（`coreHandle.app.fetch(c.req.raw, c.env)`）

`cloud/entry.ts` 启动时先核验 PostgreSQL 迁移版本、运行角色权限、S3 配置与数据卷可写性，随后调用 `await createServer(cloudServerOptions)` 获取 `coreHandle`（**不调用 `coreHandle.listen()`**）。外层 `@hono/node-server` 在容器内监听 **`0.0.0.0:41730`**，Docker Compose 仅将其发布至宿主机回环 **`127.0.0.1:41730:41730`**。鉴权与路由过滤通过后，网关直接将同一原始请求送入 `coreHandle.app.fetch(c.req.raw, c.env)`——避免二次本地 HTTP 序列化与提前消费流，完整保留 `c.env.incoming` 供 `archive-upload.ts` 原生流迭代；关停时外层独立挂载 `httpShutdown(outerServer)` 排空连接，并联动 `await coreHandle.close()`（`server/http-shutdown.ts:86` 已原生兼容 `server.listening === false`）。

```mermaid
flowchart TB
  Client["外部种子客户浏览器"] -->|"HTTPS (443)"| Nginx["宿主机现有 Nginx / 云 SLB"]
  Nginx -->|"HTTP 127.0.0.1:41730"| CloudApp["Cloud Gateway Hono App (0.0.0.0:41730)"]

  subgraph AppContainer["OpenTV Cloud 容器 (Node 22.19+ & FFmpeg)"]
    CloudApp --> AuthSSR["/auth/* 登录/邀请 SSR 页 & /api/cloud/* 会话/管理 API"]
    CloudApp --> Firewall["CloudRoutePolicy 白名单防火墙 + Session & ALS TenantContext 注入"]
    Firewall -->|"同进程 coreHandle.app.fetch(req, env) + CSP connect-src 注入"| CoreServer["OpenTV Core createServer() (server/index.ts)"]
    CoreServer --> HttpJobs["HttpJobs + PG JobSchedulerAdapter (排队与执行解耦)"]
    CoreServer --> ProjStore["Workspace-Scoped ProjectStore + 清单驱动 S3 读写穿透缓存"]
    CoreServer --> ProvStore["ProviderService + Tenant Sub-Key & 双轨 QuotaLedger Hook"]
  end

  Firewall --> PG[("PostgreSQL 16 (opentv 最小权限角色)")]
  HttpJobs --> PG
  ProvStore --> PG
  ProjStore --> LocalCache["受限本地 SSD 卷 (workspaces/<wsId>/ + LRU 媒体缓存)"]
  ProjStore --> S3[("阿里云 OSS / 腾讯云 COS (undici SigV4)")]
  ProvStore --> MaaS["Aiapbot MaaS API (每 Workspace 独立子 Key)"]
  AuthSSR --> SMTP["原生 TLS SMTP 发信通道"]
```

### 3.4 核心层薄注入契约（`server/cloud-contracts.ts`）

`server/cloud-contracts.ts` 仅声明纯 TypeScript 接口（零外部依赖）。`ServerOptions.cloud?` 一次性传入云端适配器集合（桌面、stdio、既有 `packages/opentv` 均不传入，保持 100% 原路径）：

| 接缝 | 云端职责与源码落点 |
| :--- | :--- |
| 既有 `canAccessProject`、`getUserDataScope`、`trustedOrigins` + 新增 `cloud.runtimeSnapshot` | 只读同步授权判断、租户上下文与冷启动固定策略快照（`enableWatcher: false`、`writeRuntimeState: false`），修正 `server/index.ts:326` 令显式注入的策略在首条请求前立即生效，不依赖 `listen()` |
| `cloud.extraConnectSrc?: readonly string[]` | 注入 `server/renderer-policy.ts:13`，按已启用的存储读模式向 `connect-src` 追加规范化 HTTPS Origin |
| `ProjectStore` 的 `workspaceRoot()`、`onProjectReserved()`、`commitCreation()`、`assetStorage` | 封装 `managedProjectsRoot()`，初始化期仅私有可见，提交成功后原子发布并同步刷新清单（第 5、7 章） |
| `ProviderService` 的 `tenantCredentialHook`、`tenantSettings`、`billingHook` | 租户级 `/api/settings` 读取、按 Workspace/Key 分区的目录缓存、解密子 Key 注入与按批次收费拦截（第 6 章） |
| `JobLimits.scheduler?: JobSchedulerAdapter` + `withResource()` | 接入 `HttpJobs`、`WorkflowExecutor`、`AgentRuntime` 与 `ffmpegMedia` 的排队门禁、槽位租约与结果兜底读取（第 9 章） |


---

## 4. PostgreSQL 控制面数据模型（完整 DDL、角色权限与索引契约）

Phase 1 直接使用 **PostgreSQL 16**（`cloud/package.json` 内的原生 `pg` 连接池 + 参数化 SQL + 版本化迁移 `cloud/migrations/001_init.sql`）。所有金额与额度统一使用**整数微元（`BIGINT micro_units`，`1 CNY = 1,000,000 micro_units`）**，应用层使用 `bigint`，HTTP/JSON 传输使用十进制整数字符串，严禁经 `Number` 中转丢失精度。

### 4.1 迁移锁与最小权限角色分工

- **`opentv_bootstrap`（迁移与初始化角色）**：仅用于 `docker/postgres-init/00-roles.sh` 与一次性 `opentv-migrate` 容器（或管理员显式执行 `admin-cli.ts migrate`）；使用单连接事务级顾问锁（`pg_advisory_xact_lock`）核对 `schema_migrations(version, checksum)`，同一校验和幂等跳过、漂移立即中止，同一事务执行全部 DDL 后写入版本记录。
- **`opentv`（运行角色，配置于应用 `.env.cloud`）**：仅授予 `CONNECT`、表级 `SELECT / INSERT / UPDATE / DELETE` 与序列 `USAGE`；**对 `quota_ledger` 仅授予 `SELECT, INSERT`**（禁止 `UPDATE / DELETE`，财务纠偏只能追加 `ADJUST` 流水）；严禁赋予 `CREATE` 或超级用户权限。应用启动时仅核对当前最新 `schema_migrations.version`，版本不符立即 Fail-Closed 退出。

### 4.2 完整表结构与约束（`cloud/migrations/001_init.sql`）

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version           TEXT PRIMARY KEY,
  checksum          TEXT NOT NULL,
  applied_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 1. 用户、租户级偏好虚拟化与会话
CREATE TABLE users (
  id                TEXT PRIMARY KEY,               -- 'usr_' + 16位安全随机ID
  email             TEXT NOT NULL UNIQUE,           -- trim + lowercase 归一化邮箱
  password_hash     TEXT NOT NULL,                  -- node:crypto scrypt 参数化编码
  display_name      TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  default_ws_id     TEXT,                           -- 成员插入后回填，外键设为 ON DELETE SET NULL 破除删除环
  settings_json     JSONB NOT NULL DEFAULT '{}'::jsonb, -- 租户 UI 偏好（locale/theme 等，替代全局 config.json）
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at     TIMESTAMPTZ
);

CREATE TABLE email_verifications (
  id                BIGSERIAL PRIMARY KEY,
  email             TEXT NOT NULL,
  purpose           TEXT NOT NULL CHECK (purpose IN ('signup', 'login', 'reset_password')),
  code_sha256       TEXT NOT NULL,
  attempts          INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  requester_ip      TEXT,
  expires_at        TIMESTAMPTZ NOT NULL,
  consumed_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_email_verif_lookup ON email_verifications (email, purpose, expires_at DESC);

-- 2. Workspace（与 VideoOrder.workspaceId='aiapbot' 严格区分）、成员、会话与邀请码
CREATE TABLE workspaces (
  id                    TEXT PRIMARY KEY,           -- 'ws_' + 16位安全ID（兼作 workspaces/<id> 目录名）
  slug                  TEXT NOT NULL UNIQUE,
  name                  TEXT NOT NULL,
  kind                  TEXT NOT NULL DEFAULT 'personal' CHECK (kind IN ('personal', 'team')),
  owner_user_id         TEXT NOT NULL REFERENCES users(id),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen')),
  max_concurrent        INT NOT NULL DEFAULT 2 CHECK (max_concurrent > 0),
  max_ffmpeg_slots      INT NOT NULL DEFAULT 1 CHECK (max_ffmpeg_slots > 0),
  storage_limit_bytes   BIGINT NOT NULL DEFAULT 10737418240 CHECK (storage_limit_bytes >= 0), -- 10 GiB
  storage_reserved_bytes BIGINT NOT NULL DEFAULT 0 CHECK (storage_reserved_bytes >= 0),
  default_models_json   JSONB NOT NULL DEFAULT '{}'::jsonb, -- 空间级默认模型
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE users ADD CONSTRAINT fk_users_default_ws
  FOREIGN KEY (default_ws_id) REFERENCES workspaces(id) ON DELETE SET NULL;

CREATE TABLE workspace_members (
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role              TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'admin', 'editor', 'viewer')),
  joined_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE sessions (
  id                TEXT PRIMARY KEY,
  token_sha256      TEXT NOT NULL UNIQUE,           -- Cookie 仅存原始 token，库内存 SHA-256
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_ws_id      TEXT NOT NULL,
  ip_address        TEXT,
  user_agent        TEXT,
  expires_at        TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (active_ws_id, user_id)
    REFERENCES workspace_members(workspace_id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_sessions_user ON sessions (user_id, expires_at);

CREATE TABLE invite_codes (
  code_sha256       TEXT PRIMARY KEY,
  code_hint         TEXT NOT NULL,
  grant_micro       BIGINT NOT NULL DEFAULT 50000000 CHECK (grant_micro >= 0),      -- 默认 ¥50.00
  daily_limit_micro BIGINT NOT NULL DEFAULT 20000000 CHECK (daily_limit_micro >= 0),-- 默认 ¥20.00
  max_uses          INT NOT NULL DEFAULT 1 CHECK (max_uses > 0),
  used_count        INT NOT NULL DEFAULT 0 CHECK (used_count BETWEEN 0 AND max_uses),
  target_ws_id      TEXT REFERENCES workspaces(id),
  note              TEXT,
  expires_at        TIMESTAMPTZ,
  revoked_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. 项目归属索引与发布生命周期（preparing -> ready -> deleting）
CREATE TABLE projects_index (
  project_id        TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by        TEXT REFERENCES users(id),
  name              TEXT NOT NULL DEFAULT '',
  storage_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (storage_bytes >= 0),
  publication       TEXT NOT NULL DEFAULT 'preparing'
    CHECK (publication IN ('preparing', 'ready', 'deleting', 'aborted')),
  deleted_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, project_id)
);
CREATE INDEX idx_projects_ws ON projects_index (workspace_id)
  WHERE deleted_at IS NULL AND publication = 'ready';

-- 4. MaaS 子 Key 池（支持 draining 排空轮换态，保护在途订单 accountHash 恢复）
CREATE TABLE maas_sub_keys (
  id                TEXT PRIMARY KEY,
  key_fingerprint   TEXT NOT NULL UNIQUE,           -- 严格使用 aiapbotAccountHash(subKey)
  key_hint          TEXT NOT NULL,
  ciphertext_b64    TEXT NOT NULL,                  -- AES-256-GCM(masterKey, iv, aad=id:key_version)
  iv_b64            TEXT NOT NULL,
  auth_tag_b64      TEXT NOT NULL,
  key_version       INT NOT NULL DEFAULT 1,
  status            TEXT NOT NULL DEFAULT 'available'
    CHECK (status IN ('available', 'assigned', 'draining', 'disabled')),
  workspace_id      TEXT REFERENCES workspaces(id),
  assigned_at       TIMESTAMPTZ,
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  CHECK (
    (status = 'available' AND workspace_id IS NULL) OR
    (status IN ('assigned', 'draining') AND workspace_id IS NOT NULL) OR
    status = 'disabled'
  )
);
CREATE UNIQUE INDEX idx_maas_keys_active_ws ON maas_sub_keys (workspace_id) WHERE status = 'assigned';
CREATE INDEX idx_maas_keys_pool ON maas_sub_keys (status, created_at) WHERE status = 'available';
CREATE INDEX idx_maas_keys_recovery ON maas_sub_keys (workspace_id, key_fingerprint)
  WHERE status IN ('assigned', 'draining');

-- 5. 空间配额、按业务日额度表、收费操作表与不可变流水账本
CREATE TABLE workspace_quotas (
  workspace_id      TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  balance_micro     BIGINT NOT NULL DEFAULT 0 CHECK (balance_micro >= 0),
  reserved_micro    BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micro >= 0),
  daily_limit_micro BIGINT NOT NULL DEFAULT 20000000 CHECK (daily_limit_micro >= 0),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE quota_days (
  workspace_id      TEXT NOT NULL REFERENCES workspace_quotas(workspace_id) ON DELETE CASCADE,
  business_date     DATE NOT NULL,                  -- 按 OPENTV_BILLING_TZ (Asia/Shanghai) 计算
  limit_micro       BIGINT NOT NULL CHECK (limit_micro >= 0),
  held_micro        BIGINT NOT NULL DEFAULT 0 CHECK (held_micro >= 0),
  charged_micro     BIGINT NOT NULL DEFAULT 0 CHECK (charged_micro >= 0),
  PRIMARY KEY (workspace_id, business_date)
);

-- 6. HttpJobs 融合式持久化任务表（id 严格对齐 WorkflowJob.id）
CREATE TABLE cloud_jobs (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspaces(id),
  user_id             TEXT NOT NULL REFERENCES users(id),
  project_id          TEXT NOT NULL,                -- 对外 job.projectId（导入/模板可为私有随机 scope）
  resolved_project_id TEXT,                         -- 创建成功后关联真实 projects_index.project_id
  canvas_id           TEXT,
  node_id             TEXT,
  job_kind            TEXT NOT NULL,                -- 对齐 WorkflowJob['kind']
  resource_class      TEXT NOT NULL DEFAULT 'remote' CHECK (resource_class IN ('remote', 'ffmpeg')),
  status              TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'waiting', 'error', 'cancelled')),
  priority            INT NOT NULL DEFAULT 100,
  submission_key      TEXT NOT NULL,                -- 客户端 Idempotency-Key 或网关生成的 srv_<uuid>
  request_digest      TEXT NOT NULL,
  job_json            JSONB NOT NULL,               -- 脱敏 WorkflowJob 快照（含单调递增 seq）
  spec_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_json         JSONB,                        -- 有界脱敏结果（供重启后 GET /api/jobs/:jid 兜底读取）
  archive_meta_json   JSONB,                        -- 导出 ZIP 私有 S3 对象引用、文件名、大小与过期时间
  maas_job_id         TEXT,
  worker_id           TEXT,
  run_epoch           BIGINT NOT NULL DEFAULT 0,
  lease_until         TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  expires_at          TIMESTAMPTZ,
  error_code          TEXT,
  error_message       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at          TIMESTAMPTZ,
  finished_at         TIMESTAMPTZ,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, user_id, submission_key),
  FOREIGN KEY (workspace_id, resolved_project_id)
    REFERENCES projects_index(workspace_id, project_id)
);
CREATE INDEX idx_cloud_jobs_project ON cloud_jobs (workspace_id, resolved_project_id, created_at DESC);
CREATE INDEX idx_cloud_jobs_lease ON cloud_jobs (lease_until) WHERE status = 'running';

CREATE TABLE charge_operations (
  workspace_id            TEXT NOT NULL,
  op_id                   TEXT NOT NULL,
  job_id                  TEXT NOT NULL,
  node_id                 TEXT,
  batch_idx               INT,
  call_idx                INT NOT NULL,
  key_id                  TEXT NOT NULL,
  order_id                TEXT,
  task_id                 TEXT,
  request_digest          TEXT NOT NULL,
  upstream_idempotency_key TEXT NOT NULL,
  business_date           DATE NOT NULL,
  quote_json              JSONB NOT NULL,           -- 报价版本、来源、参数与上限快照
  estimate_micro          BIGINT NOT NULL CHECK (estimate_micro > 0),
  actual_micro            BIGINT CHECK (actual_micro >= 0),
  state                   TEXT NOT NULL
    CHECK (state IN ('reserved', 'dispatching', 'pending', 'unknown', 'settled', 'released')),
  delivery                TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery IN ('pending', 'saved', 'failed', 'not_applicable')),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, op_id),
  UNIQUE (workspace_id, upstream_idempotency_key),
  FOREIGN KEY (workspace_id, job_id) REFERENCES cloud_jobs(workspace_id, id),
  FOREIGN KEY (workspace_id, key_id) REFERENCES maas_sub_keys(workspace_id, id),
  FOREIGN KEY (workspace_id, business_date) REFERENCES quota_days(workspace_id, business_date)
);
CREATE INDEX idx_charge_reconcile ON charge_operations (state, updated_at);
CREATE INDEX idx_charge_by_task ON charge_operations (workspace_id, key_id, task_id);

CREATE TABLE quota_ledger (
  id                BIGSERIAL PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id),
  op_id             TEXT,
  entry_type        TEXT NOT NULL CHECK (entry_type IN ('GRANT', 'RESERVE', 'SETTLE', 'RELEASE', 'ADJUST')),
  delta_balance     BIGINT NOT NULL,
  delta_reserved    BIGINT NOT NULL DEFAULT 0,
  overshoot_micro   BIGINT NOT NULL DEFAULT 0,
  balance_after     BIGINT NOT NULL,
  idempotency_key   TEXT NOT NULL UNIQUE,
  modality          TEXT,
  model_id          TEXT,
  project_id        TEXT,
  maas_job_id       TEXT,
  meta_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, op_id) REFERENCES charge_operations(workspace_id, op_id),
  CHECK (entry_type IN ('GRANT', 'ADJUST') OR (entry_type IN ('RESERVE', 'SETTLE', 'RELEASE') AND op_id IS NOT NULL))
);
CREATE UNIQUE INDEX idx_ledger_one_hold ON quota_ledger (workspace_id, op_id) WHERE entry_type = 'RESERVE';
CREATE UNIQUE INDEX idx_ledger_one_outcome ON quota_ledger (workspace_id, op_id)
  WHERE entry_type IN ('SETTLE', 'RELEASE');
CREATE INDEX idx_ledger_ws_time ON quota_ledger (workspace_id, created_at DESC);

-- 7. 资源执行槽位租约（与外部挂起账单严格解耦）与不可变资产版本清单
CREATE TABLE resource_limits (
  resource_class    TEXT PRIMARY KEY CHECK (resource_class IN ('remote', 'ffmpeg')),
  capacity          INT NOT NULL CHECK (capacity > 0)
);
INSERT INTO resource_limits VALUES ('remote', 20), ('ffmpeg', 2) ON CONFLICT DO NOTHING;

CREATE TABLE work_units (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL,
  job_id            TEXT NOT NULL,
  resource_class    TEXT NOT NULL REFERENCES resource_limits(resource_class),
  priority          INT NOT NULL DEFAULT 100,
  status            TEXT NOT NULL
    CHECK (status IN ('queued', 'running', 'detached', 'done', 'failed', 'cancelled')),
  worker_id         TEXT,
  epoch             BIGINT NOT NULL DEFAULT 0,
  lease_until       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, job_id) REFERENCES cloud_jobs(workspace_id, id)
);
CREATE INDEX idx_unit_pick ON work_units (resource_class, priority, created_at, id) WHERE status = 'queued';
CREATE INDEX idx_unit_live ON work_units (resource_class, workspace_id, lease_until) WHERE status = 'running';

CREATE TABLE asset_versions (
  workspace_id      TEXT NOT NULL,
  project_id        TEXT NOT NULL,
  rel               TEXT NOT NULL,                  -- 项目相对路径（如 assets/videos/clip-1.mp4）
  version_id        TEXT NOT NULL,
  object_key        TEXT NOT NULL UNIQUE,
  size_bytes        BIGINT NOT NULL CHECK (size_bytes >= 0),
  sha256            TEXT NOT NULL,
  item_json         JSONB NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('staged', 'uploaded', 'live', 'retired', 'purged')),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project_id, rel, version_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects_index(workspace_id, project_id)
);
CREATE UNIQUE INDEX idx_asset_current ON asset_versions (workspace_id, project_id, rel) WHERE state = 'live';
CREATE INDEX idx_asset_cleanup ON asset_versions (state, updated_at);
```

---

## 5. 认证、邀约注册、路由防火墙与同步授权模型

### 5.1 零第三方依赖认证与邀约注册单事务

1. **密码与邮箱验证码**：
   - 使用 Node 22 原生 `node:crypto.scrypt`（`N=16384, r=8, p=1, keylen=64` + 16B 随机盐）哈希密码，零 C++ 原生编译依赖。
   - 邮箱 6 位数字验证码通过原生 `node:tls`/`node:net` 极简 SMTP 客户端发信（事务外发送）；库内仅存 `SHA-256(email + ':' + purpose + ':' + code + serverPepper)`，有效期 10 分钟、单条最多失败 5 次；**验证错误计数通过独立已提交更新自增**（防止外层事务回滚抵消限次），签发新码同步作废同邮箱同用途旧码；按 IP（3 次/分、15 次/时）与邮箱（60 秒冷却）限流。
2. **邀约注册单事务与 Cookie 防护**：
   - 提交 `email + otpCode + password + inviteCode` 时，在单笔事务内完成：① 锁定并消费最新有效 `email_verifications` → ② 条件扣减 `invite_codes`（要求 `revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AND used_count < max_uses AND target_ws_id IS NULL`）→ ③ `SELECT id FROM maas_sub_keys WHERE status = 'available' ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`（空行时做 1 次短退避重试区分锁竞争与池空）→ ④ 建 `users`、`workspaces`、`workspace_members(owner)` 并回填 `users.default_ws_id` → ⑤ 绑定 `maas_sub_keys(status='assigned')` → ⑥ 建 `workspace_quotas` 与首笔 `GRANT` 流水 → ⑦ 建 `sessions`。
   - HTTPS 下签发 `__Host-opentv_sid`（`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=1209600`），所有 Cookie 写请求（含登录/注册/登出）强制校验受信 `Origin` + CSRF 令牌；`next` 跳转参数仅允许解析后同源的站内路径；`GET /auth/login`、`GET /auth/signup` 展示表单，`POST /auth/logout` 撤销会话并清 Cookie。

> ✅ **[已拍板：D1 = 方案 A]** 子 Key 池耗尽时，邀约注册事务直接回滚返回 `503 INVITE_KEY_POOL_EMPTY`，保留邀请码并输出 `ERROR [KEY_POOL_EMPTY]` 告警，确保 100% 物理账单隔离；代码层严禁提供环境变量旁路降级至共享兜底池。

### 5.2 `CloudRoutePolicy` 路由防火墙与 `opentv-native` 服务端锁死

`cloud/route-policy.ts` 先对请求方法与规范路径做**白名单匹配**，未登记路由返回 `404`，显式禁用能力返回 `403`，禁止路径含糊请求跌落至备用 API 前缀或 SPA fallback；网关自处理 API 同样套用 `guardApiRequests(true, trustedOrigins)` 并校验 CSRF。同时修正 `server/index.ts:326` 为优先使用显式传入的 `cloud.runtimeSnapshot`（强制 `maasOnly = true`、`pricingPageEnabled = false`、`killSwitches = { localAgentsAutoDetect: false, localH3Install: false, openSkydive: false }`），首条请求前立即生效且不依赖 `listen()`。

| 路由组 | 云端处置策略 | 代码依据与防护点 |
| :--- | :--- | :--- |
| `/auth/*`、`GET /api/health`、静态产物 | 按 5.1 放行；未登录 `/api/health` 仅返回 `{ ok: true }`，已登录仅附 `version / ffmpegAvailable / ffprobeAvailable`（**绝不泄露 `projectsDir`**） | 防止暴露宿主机路径与未授权探针 |
| `GET /api/cloud/session`、`/api/cloud/admin/*` | `/session` 需有效 Session；管理操作 Phase 1 优先走 CLI，若开管理 API 则强制私网源 IP + `OPENTV_ADMIN_TOKEN` Bearer + 审计日志 | 防止管理接口公网暴露 |
| `/mcp`、`/mcp/*`、`/api/mcp/*`、`/api/agents`、`/api/agents/*`、`/api/agent-models/*` | **硬拦截 `403`**（注：项目级 `/api/projects/:id/agent/*` 按下方 Agent 细则放行） | 封堵 `POST /api/agents/custom`（`server/index.ts:2670`）任意 `bin` RCE、宿主机 CLI 发现与公网 `/mcp` |
| `/api/local-h3/*`、`/api/voice-companion/*`、`/api/diagnostics/*`、`/api/account/*`、`/api/billing/*`、`/api/projects/link` | **硬拦截 `403`**；普通 `POST /api/projects` 同步剥离并拒绝 `rootDir` 参数 | 禁止本地 GPU/语音大模型下载、跨租户诊断缓冲泄露（`L2621`）、单机登录与目录挂载（`L691, 734`） |
| `/api/providers`、`/api/templates`、`/api/models`、`/api/skills` | `GET` 只读返回云端已验证目录（`/api/providers` 保持 `{ providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled, hasApiKey }] }` 反映真实子 Key 绑定）；**拦截全部写操作与 `refresh=true` 触发全服刷新** | 防止篡改公共模板（`L2134-2152`）、覆写全局 Key 或触发无授权全服目录拉取（`L2111`） |
| `GET / PATCH /api/settings`、`GET /api/runtime-config` | **PG 租户虚拟化**：读写 `users.settings_json`（locale/theme 白名单）与 `workspaces.default_models_json`，与 `providers.getUserSettings()`、`getBootstrappedUiPreferences()` 共读同一适配器 | 杜绝单机 `config.json` 跨租户串扰（`L2532, L3561`），保留 `X-OpenTV-Settings-Source` 与校验语义 |
| `/api/projects/*`、`/api/assets`、`/api/materials*`、`/api/jobs/*`、`/api/events` | 鉴权通过后注入 `TenantContext` 转发 `coreHandle`；所有项目/任务/SSE 均受租户隔离保护 | 按 5.3 与第 7、9 章执行 |
| `/api/remake/*`、`/api/interactive/*`、`/api/projects/:id/3d/*` | 逐项通过租户归属校验、资源计量与安全回归测试后按 `capabilities` 开关放行；未验收前 API 返回 `403` 且前端隐藏入口 | 避免旁路越权或未计费调用 |

**项目内 Agent 服务端强制锁死（`opentv-native`）**：
- 在 `server/agents/runtime.ts:153,1605,1671-1673,3939-3942,5157` 植入云模式约束：创建会话、切换模型、加载旧会话、发送/排队消息与最终执行前，**服务端强制校验且仅允许 `NATIVE_AGENT_ID = 'opentv-native'`**，显式传入其他 `agentId` 或含非原生 ID 的导入旧会话一律拒绝执行（仅保留历史只读）；
- `server/agents/pi-embedded.ts:225,292-302` 对内置工具集与 `extraTools` 取云端白名单交集，逐次绑定项目与租户上下文，工具内触发的生成/文本轮次直接接入第 6 章账本与第 9 章租约。

### 5.3 项目提交发布、零竞态授权与缓存分区

1. **同步 `canAccessProject` 归属投影**：网关每次验证 PG Session、用户状态、空间状态与成员资格后，通过 `WeakMap<Request, TenantContext>` 挂接 `{ userId, tenantWorkspaceId, sessionId, ownedProjects }`（`ownedProjects` 仅包含 `publication = 'ready' AND deleted_at IS NULL` 的项目集合，按空间缓存并在变更时同步刷新）。`canAccessProject(req, id)` 以 `O(1)` 同步判定有效身份 + 规范项目 ID + 归属集合；`getUserDataScope(req)` 返回 `{ accountId: userId, workspaceId: tenantWorkspaceId }`。
2. **创建期严格隔离，提交后再发布（避免与 `withProjectCreation` 失败清理冲突）**：
   - `withProjectCreation` 期间，`reserveImportRoot` 仅把新 ID 登记到本次请求的私有初始化集合并写 `projects_index(publication='preparing')`，此时并发 `listProjects` 或其他连接**不可见半成品**；
   - 初始化内完成文件写入、清单构建与资产校验后，由 `commitCreation` 在短事务中置 `publication = 'ready'`、绑定 `cloud_jobs.resolved_project_id` 并持久化创建结果；
   - 事务提交成功后立即更新 `ownedProjects`、再发射 `project:updated` SSE 事件（调整 `server/index.ts:679-728`、`archive-prompt-routes.ts:45-58` 与 `L2161-2175` 统一在提交后发事件）；若提交前失败则清理临时目录、归还容量预留并置 `aborted`；若提交响应因断网不明，先按 `project_id` 查库，不盲目走 `store.ts:459-461` 删除分支。
3. **跨进程撤销与 `ProviderService` 缓存分区**：
   - `users suspend` / 空间冻结 / 登出通过 PG `NOTIFY` + 心跳复核立即断开对应会话的项目 SSE 与 Agent SSE；
   - `server/providers/store.ts:1345-1355,1400-1402` 的常规/fast 模型目录缓存、在途请求与刷新键全部按 `(tenantWorkspaceId, keyId, keyVersion, queryKey)` 分区，子 Key 轮换时即时失效，无租户身份绝不回退读取全局配置。

---

## 6. MaaS 子 Key 池（含 `draining` 轮换）与双轨计价两阶段额度账本

### 6.1 加密子 Key 池、`draining` 无损轮换与超分规则

1. **AES-256-GCM 加密与指纹一致性**：
   - 管理员通过 `admin-cli.ts keys import --stdin` 批量导入 MaaS 控制台预建子 Key；采用 32 字节 `OPENTV_MASTER_KEY`、每行随机 IV、以 `${keyId}:${keyVersion}` 作为 AAD 执行 AES-256-GCM 加密，指纹严格复用 `aiapbotAccountHash(rawKey)`；主密钥支持多版本轮换重加密。
   - 暴露可插拔 `MaasSubKeyProvisioner`（`claim` / `rotate` / `disable`），Phase 1 使用 `PooledSubKeyProvisioner`，待 MaaS 开放管理接口后无缝切换 `RemoteApiSubKeyProvisioner`。
2. **原子轮换与在途订单恢复**：
   - `keys rotate --workspace <wsId>` 在同一事务将旧子 Key 置 `'draining'`、领新子 Key 置 `'assigned'`；
   - **新请求一律只用 `assigned` 主子 Key**；在途订单恢复（`recoverAiapbotVideo` / `recoverAiapbotImage`）按 `(tenantWorkspaceId, key_fingerprint = order.accountHash)` 精确匹配 `status IN ('assigned', 'draining')` 的原 Key，使换 Key 不中断长耗时订单结算；`disabled` 永不使用。
   - **视频超分 Scheme C 守则**：仅当来源 `VideoOrder` 经服务端确认且其 `accountHash` 与当前 `assigned` 主子 Key 指纹一致时才传 `source_job_id`；若空间已轮换新子 Key，自动走 `aiapbot-video-upscale.ts:434-436,514-550` 的已授权文件预签名上传分支，严禁用 `draining` 旧 Key 签发新单。
   - **字段语义红线**：`project.json` 中的 `VideoOrder.workspaceId` 继续固定存 `'aiapbot'`（`server/providers/store.ts:2839`），云端租户统一用 `tenantWorkspaceId` / `workspace_id`。

### 6.2 双轨 CNY 计价（解决 P0-5 全模态阻塞）与两阶段防刷账本

针对 `server/providers/aiapbot.ts:779-793` 当前返回 `estimatedCostUsd: 0` 且仅视频通道具备 `/v1/video/generations/preflight` 的实情，Phase 1 采用**确定性双轨人民币计价体系**，保证 Day 1 文本/生图/常规视频/超分/语音全部可封顶、可结算、可上线：

1. **轨 1 — 上游实时询价优先（视频超分等支持 `preflight` 的模型）**：
   - 调用 `POST /v1/video/generations/preflight` 获取人民币 `reserve_amount`（换算为整数 `micro_cny`），记入 `charge_operations.quote_json(source='upstream_preflight')`。
2. **轨 2 — 版本化本地 CNY 封顶价目表（`cloud/billing/tariffs.json`，覆盖全部其余模型）**：
   - 按模型与模态定义运营审核过的版本化人民币封顶单价（例如：`text` 按 `max_input_tokens + max_output_tokens` 上限封顶；`image` 按张数/分辨率档位固定 CNY 单价；`video` 按分辨率×时长秒数 CNY 单价；`audio` 按字符/时长上限封顶），所有计算均采用整数/定点运算向上取整，生成 `{ currency: 'CNY', estimateMicro, tariffVersion, source: 'local_tariff', quantity, unit }` 存入 `quote_json`。
   - **白名单封顶原则**：只有录入 `tariffs.json`（或具备已验证上游 `preflight`）的模型才会在云端目录暴露为可用并允许付费调用；未定价的新增上游模型默认置为禁用提示，绝不发生无上限裸奔扣费。
3. **两阶段事务与按业务日精准结算（`RESERVE → SETTLE / RELEASE`）**：

```mermaid
sequenceDiagram
  participant U as 节点 / 批次 / Agent 调用
  participant L as QuotaLedger (PG 事务)
  participant P as ProviderService (空间 assigned 子 Key)

  U->>L: 1. reserve(tenantWsId, opId, estMicro, businessDate)
  Note over L: 按序加锁 workspace_quotas -> quota_days(D) -> charge_operations<br/>校验 balance >= E 且 held[D] + charged[D] + E <= limit[D]<br/>balance -= E; reserved += E; held[D] += E; 写 RESERVE 流水
  alt 余额或单日上限不足
    L-->>U: 402 QUOTA_EXCEEDED（零上游调用）
  else 预留提交成功，CAS reserved -> dispatching
    L->>P: 2. 携带确定性 upstream_idempotency_key 调用 MaaS
    alt 拿到终态（上游实收优先，无则按 tariffs.json 实际规格算实际费用 A）
      P->>L: 3a. settle(opId, A, taskId)
      Note over L: C = min(A, balance + E); overshoot = A - C<br/>balance += E - C; reserved -= E; held[D] -= E; charged[D] += C<br/>写 SETTLE 流水（与 RELEASE 互斥唯一）
    else 上游已接单轮询超时 / 网络失联无法确认是否扣费
      P->>L: 3b. 置 pending / unknown，立即释放执行槽但保持资金冻结，交后台核对
    else 证实未发出或上游明确返回未扣费失败
      P->>L: 3c. release(opId)
      Note over L: balance += E; reserved -= E; held[D] -= E; 写 RELEASE 流水
    end
  end
```

- **批次与多模态细粒度计费**：`op_id` 由 `(jobId, nodeId, batchIdx, callIdx)`（进程内 Agent 工具则由 `(sessionId, turnId, toolCallId, callIdx)`）确定性派生；按 `OPENTV_BILLING_TZ`（默认 `Asia/Shanghai`）记入提交时的原始业务日 `D`，跨午夜结算/释放只回冲原业务日 `D`，绝不污染次日限额；严格满足账本守恒不变量：`balance + reserved == GRANT + 净 ADJUST - 累计实扣 C`，且 `reserved == 所有未决 charge_operations.estimate_micro 之和`。
- **未知态与交付解耦**：断网、进程退出、用户取消或本地保存失败均不视为免费；若已拿到 `taskId` 则立即写入 `charge_operations` 与项目订单；未知态禁止自动重发或自动退款，仅在确认终态后结算/释放；已结算但下载落盘失败仅走交付重试（`delivery: 'pending' -> 'saved'`），绝不二次计费。

> ✅ **[已拍板：D2 = 方案 A]** 单次实际结算略超预扣额（`A > E`）时，可用余额最多扣至 `0`（`C = min(A, balance + E)`，不产生负余额欠款、不扣留已生成成片），差额记入 `quota_ledger.overshoot_micro` 并输出运营告警用于校准 `tariffs.json`。


---

## 7. 多租户项目目录隔离、清单驱动 S3 读写穿透与 CSP/分流契约

### 7.1 `ProjectStore` 按 Workspace 物理分桶与 `ProjectMetaRepository` 演进接缝

1. **双模式目录拓扑与 `managedProjectsRoot()` 收敛**：
   - **桌面本地模式（`hosted = false`）**：维持 `<projectsRoot>/<projectId>/project.json` 扁平目录与 linked registry 100% 不变。
   - **云端多租户模式（显式注入 `cloud` 且身份完整）**：在 `ProjectStore` 提取 `managedProjectsRoot()` 统一供建目录、文件锁、列表、解析、删除与导入使用，云端关闭 linked registry 回退：
     ```text
     <projectsRoot>/
     ├── workspaces/
     │   └── <tenantWorkspaceId>/
     │       └── <projectId>/
     │           ├── project.json
     │           ├── assets-index.json
     │           ├── canvases/*.canvas.json
     │           └── assets/{images,videos,audio,3d,scripts,files,characters}/
     └── .users/<sha256(JSON.stringify([accountId, tenantWorkspaceId]))>/
     ```
   - `listProjects()` 取 PG `projects_index(publication='ready', deleted_at IS NULL)` 与该空间物理目录的交集（`O(单空间项目数)`）；若索引存在但目录异常缺失则记结构化告警，绝不向其他空间目录回退查找。
2. **`ProjectMetaRepository` 抽象**：在 `cloud/storage/project-repo.ts` 定义项目与画布元数据接口，Phase 1 由 `WorkspaceFsProjectRepository` 实现；Phase 2 多副本扩容前完成双读校验与停写演练后无缝迁至 `PgJsonbProjectRepository`。

### 7.2 清单驱动（`asset_versions`）S3 读写穿透、归档完整物化与 CSP/分流

1. **零 SDK 膨胀且 `od/no-raw-fetch` 合规的 S3 客户端（`cloud/storage/s3-client.ts`）**：
   - 基于 Node 22 原生 `node:crypto`（AWS SigV4）与仓库根已安装的 **`undici`（`request` / `Pool`，严禁调裸 `fetch`）**实现 `putObjectStream`、`getObjectStream`、`headObject`、`deleteObject`、`deletePrefix` 与 `presignGetUrl` / `presignPutUrl`。面向阿里云 OSS、腾讯云 COS、Cloudflare R2 与 MinIO，上线前逐项验通签名、寻址风格、分片上传、HTTP `Range` 与 CORS。
2. **版本化写入穿透与原子容量预留（`cloud/storage/asset-storage.ts`）**：
   - 统一覆盖 `saveAssetBuffer`、`importAssetFile`、`registerExistingAsset`、`recoverAsset`、拼接成片、封面抽帧及 ZIP/模板导入落盘；对 `server/index.ts:1161-1186` 落盘后二次登记 `ffprobe` 宽高/时长元数据，同一路径与相同 `sha256` 版本仅更新 `asset_versions.item_json` 与 `assets-index.json`，**绝不重复上传 S3 或重复计容**。
   - **四步写入协议（绝不持 PG 事务等网络 I/O）**：
     1. 流式写入有界临时盘并同步算 `size_bytes` 与 `sha256`；
     2. 短 PG 事务锁 `workspaces` 行，校验 `已用空间 + storage_reserved_bytes + size_bytes <= storage_limit_bytes`，插 `asset_versions(state='staged')` 并累加 `storage_reserved_bytes`（超限同步返 `413 STORAGE_QUOTA_EXCEEDED`，异步任务返 `pollJob` 可识别的 `409` + 同 `code`）；
     3. 事务外流式 `PUT` 不可变对象 `workspaces/<wsId>/projects/<projId>/assets/<rel去掉assets前缀>/<versionId>`，核验长度与 ETag/摘要后置 `'uploaded'`；
     4. 持项目写锁在短 PG 事务内将旧 `live` 置 `'retired'`、新版本置 `'live'`、原子修正 `projects_index.storage_bytes += new - old` 并释放 `storage_reserved_bytes`，随后原子替换本地缓存文件与 `assets-index.json` 后返回成功。删除则先撤销 `live` 可见性与用量，再异步清理旧版本本地缓存、缩略图与远端对象，重试绝不误伤同名新版本。
3. **防误回源校验、目录枚举与 ZIP 导出/导入完整性**：
   - `resolveAssetAbsolutePath(projectId, relativePath, opts?: { materialize?: boolean })` 先执行 `server/projects/store.ts:2024-2076` 的路径穿越与符号链接检查；`saveAsset*`、`registerExistingAsset`、`deleteAsset` 与恢复写入路径显式传 **`{ materialize: false }`**，杜绝写前 `404` 或删前误拉 200 MiB 视频；
   - 仅当 `materialize !== false`、本地缓存缺失且 `asset_versions(state='live')` 存在对应记录时，按 `(wsId, projId, rel, versionId)` 加单飞互斥锁（Singleflight）从 S3 流式拉回本地临时文件并校验 `sha256` 后原子 `rename`；调用方在读流/子进程/打包完成前持有版本读引用防止并发驱逐；
   - `readProjectAssets`、`listProjectFiles`、缺失媒体检测与 `GET/PUT /assets/recovery` 在云模式下统一以 `asset_versions(state='live')` 为权威清单，清晰区分「已本地驱逐（可自动物化）」与「远端真实缺失」；
   - **归档闭环**：`server/projects/archive.ts:398-439` 导出前按 `live` 快照物化全部缺失资产至有界临时目录再打包（空间不足明确报错，绝不静默产缺文件包）；`archive.ts:517-520,636-685,778-781` 导入与模板克隆按实际解压文件重建 `assets-index.json`、上传 S3 登记 `asset_versions` 后再随 `commitCreation` 发布。
4. **CSP `connect-src` 协同与 `OPENTV_S3_REDIRECT_READS=auto` 带宽卸载**：
   - `server/renderer-policy.ts:13-36` 保留主题启动脚本 hash，并按当前生效的跳转配置将 `S3_PUBLIC_ORIGIN`（及 Phase 2 `CDN_PUBLIC_ORIGIN`）注入 `connect-src`；
   - `server/index.ts:1234-1280` 在触盘前先完权限与分流：
     - **`HEAD` 探活**（`web/src/api/client.ts:568` `assetFileExists`）：直接依据 `asset_versions(live)` + 本地缓存/`headObject` 原地返回 `200/404`（**绝不发 `302`**，远端不可用返 `503`）；
     - **文本/字幕/脚本/JSON 及 `< 2 MiB` 普通文件**：直接走同源缓存流返回（附安全下载头防 MIME 嗅探）；
     - **大媒体 `GET`**（视频流或 `>= 2 MiB` 图像/音频/3D 模型）：支持 `OPENTV_S3_REDIRECT_READS=auto | 1 | 0`（默认 `auto`）。`auto` 模式下启动时由 S3 客户端向桶发一次受控预检探活（核验 `Access-Control-Allow-Origin` 命中 `OPENTV_TRUSTED_ORIGINS` 且暴露 `Content-Range / Accept-Ranges / ETag`），**验证通过即自动启用 `302` 跳转 10 分钟版本化预签名 URL**（`Cache-Control: private, no-store`）将多用户视频拖动带宽 100% 卸载给 OSS/COS；若探活未通过则自动降级同源 `206` 流并输出 `WARN [S3_CORS_FALLBACK]`（需即时注销撤销外链时亦可手动置 `0`）。
5. **本地缓存驱逐门禁**：
   - 默认 `OPENTV_LOCAL_CACHE_MAX_GB=30`（按 GiB 计）、`OPENTV_CLOUD_EVICT=0`；待 M3 清单、归档与恢复反例全绿后开启 `OPENTV_CLOUD_EVICT=1`，仅驱逐「远端 `live` 已核验 + 无活跃任务/版本读引用」的最久未访问大媒体缓存，永不驱逐 `project.json`、`assets-index.json`、`canvases/*.json`、缩略图与 `.users/`。

---

## 8. 前后端协同大视频全链路流式改造（控制 RSS 与堆峰值）

容量均按 **MiB（`1024²` 字节）**计算。鉴于本地桌面版同样支持 MaaS `200 MiB` 视频超分（`shared/aiapbot-models.ts:11`），**流式上传与视频 `200 MiB` / 非视频 `50 MiB` 分级上限在桌面与云端统一生效**（宿主 `isApiMounted()` 模式沿用宿主策略）；Base64 JSON 整体限 `<= 25 MiB`；下载结果上限沿用 `SAFE_DOWNLOAD_LIMITS.video = 500 MiB`（`server/providers/safe-download.ts:16-18`）。

| 环节 | 精确代码落点与实现 | 验收重点 |
| :--- | :--- | :--- |
| **0. 前端分级门禁** | `web/src/utils/composerFiles.ts` 保留 `MAX_UPLOAD_FILE_BYTES = 50 MiB` 兼容导出，新增 `MAX_VIDEO_UPLOAD_FILE_BYTES = 200 MiB` 与 `maxUploadBytesForFile(file)`；同步改造 `HomeView.tsx:472,491`、`AgentPanel.tsx:896,909` 与四语种提示字典 | 200 MiB 视频边界放行、201 MiB 拦截、非视频 51 MiB 拦截、混合拖拽提示 |
| **1. 服务端流式接收** | 泛化 `server/projects/archive-upload.ts:23-72` 为共用 `receiveUploadStream(req, limits, incoming)`，将 `POST /projects/:id/assets` 抽至独立模块 `server/routes/asset-upload.ts`（使 `server/index.ts` 净减 ~90 行）。优先使用 `c.env.incoming.iterator({ destroyOnReturn: false })` + `busboy` + `limitBytes`（multipart 另加 `1 MiB` 表单开销）；单文件与字段分限长，JSON 入口解析前按字节限流；在 `HttpJobs` 前设独立按租户/全局上传接收并发与暂存盘预留；`PUT /assets/recovery`（`server/index.ts:1219`）保持现有原生流直传 | 不信任客户端 `Content-Length` 与扩展名，落盘后按真实媒体头复核大小；空文件 `400`、超限 `413` 且拒绝后连接正常复用；中止/异常必删临时文件 |
| **2. 文件到文件转码与登记** | `transcodeToMp4` 改用 FFmpeg 文件到文件转码替代 `transcodeVideoBufferToMp4`，转码前后复核上限；经 `importAssetFile` 接入第 7 章 `asset_versions` 写入穿透，由 `jobs.run` 的 `dispose` 统一接管暂存清理 | 同步、异步与失败路径零暂存泄露 |
| **3. 上游流式直传 MaaS OSS** | `server/providers/aiapbot-video-upscale.ts:191-226,545-546` 文件分支改用 Node 22 原生 **`await openAsBlob(media.uploadPath, { type: media.mime })`** 组装 `FormData`，`undici` 按 fd 流式分块上传并保留 `<=30 MiB` inline / `413` 回退语义 | 原片与转码片均不再构造 `200 MiB` `Uint8Array` 双份副本 |
| **4. 远端结果安全流式下载** | `server/providers/safe-download.ts:272-396` 抽取响应与重定向校验，新增 **`safeDownloadToFile(url, destTempPath, opts)`**，复用同一套 SSRF 私网/云元数据 IP（`169.254.169.254`、`100.100.100.200`）黑名单、DNS Pinning、Fake-IP 识别、空闲超时与 `authOrigin` 隔离，将 `response.body` 经字节计数 `Transform` `pipeline` 落盘 | 超限或空闲超时即时中止并删除半文件 |
| **5. 消费端文件输出贯通** | `aiapbot-http.ts:327-349`、`aiapbot.ts:313-358,466-467,790-792`、`aiapbot-video-recovery.ts:23,50-53`、`server/workflows/executor.ts:1988-1998,2887` 同步接入下方 `MediaOutput` 联合类型：大视频结果走 `file` 分支完成等价 MP4 文件校验后直接调用 `importAssetFile` 并确保 `finally { dispose() }`，**绝不在末端 `readFile` 重新聚合成大 `Buffer`**（小图、音频与本地旧调用者保留 `buffer` 分支） | 真实生成与恢复全链路均不产生整文件堆聚合 |

```ts
export type MediaOutput =
  | { buffer: Buffer; mimeType: string; file?: never }
  | { file: string; mimeType: string; sizeBytes: number; dispose(): Promise<void>; buffer?: never };
// file 路径仅限服务端进程内部传递，严禁进入客户端 DTO 或持久化任务结果。
```

**内存验收指标**：在独立子进程中分别测试空载、`50/200 MiB` 上传、`200 MiB` 上游直传与 `500 MiB` 结果下载，同时采集 `heapUsed`、`external`、`arrayBuffers`、进程 **RSS**、容器峰值与临时盘占用；硬门禁要求**无随文件体积线性增长的整文件分配**且单请求 V8 堆增量 `< 30 MiB`（接收/上传 `< 4 MiB`、下载 `< 2 MiB` 为优化目标），不得以堆数据替代 RSS 验收。

---

## 9. `HttpJobs` 融合式 PG 调度器、租约与资金解耦及崩溃恢复矩阵

### 9.1 兼容幂等提交、云队列门禁与 `HttpJobs` 原生融合（修复 P0-1 与 P0-2）

`server/workflows/http-jobs.ts:247-315` 在桌面本地模式保持原有 `24/32` 内存门禁与 `wait=1` 同步支持不变；当注入 `JobLimits.scheduler`（云端模式）时遵循以下契约：

```ts
export interface JobScope { tenantWorkspaceId: string; userId: string; projectId: string }
export interface JobSnapshot { job: WorkflowJob; result?: unknown }
export interface JobLeaseHandle {
  epoch: string;
  signal: AbortSignal;
  releaseCompleted(resultJson?: unknown): Promise<void>;
  releaseDetached(): Promise<void>; // 转入 waiting/unknown 时立即释放并发槽，资金冻结由 charge_operations 独立维护
  releaseFailed(errorCode: string | undefined, safeMessage: string): Promise<void>;
}
export interface JobSchedulerAdapter {
  hasQueueCapacity(scope: JobScope): Promise<boolean>; // 云端排队门禁（默认全局 256 / 单空间 32）
  accept(scope: JobScope, job: WorkflowJob, submissionKey: string,
    requestDigest: string, spec: unknown): Promise<{ snapshot: JobSnapshot; created: boolean }>;
  enqueueAndAcquire(input: {
    scope: JobScope; job: WorkflowJob; unitId: string;
    resourceClass: 'remote' | 'ffmpeg'; signal: AbortSignal;
    onQueuePosition: (aheadCount: number) => void;
  }): Promise<JobLeaseHandle>;
  finish(scope: JobScope, runEpoch: string, snapshot: JobSnapshot): Promise<boolean>;
  lookupPersistedJob(scope: JobScope, jobId: string): Promise<JobSnapshot | undefined>;
  cancel(scope: JobScope, jobId: string): Promise<{ ok: boolean; job: WorkflowJob }>;
}
```

1. **兼容幂等策略（彻底修复 P0-1）**：
   - 前端 `requestJob/pollJob` 为每次用户提交自动附带一次性 `Idempotency-Key` 头（并在网络抖动重试同一意图时复用）；
   - **关键兼容性**：对**未携带 `Idempotency-Key`** 的已认证同源请求（例如 `web/src/api/client.ts:367` 的 `createProject`、`web/src/api/remake.ts:144-180` 的独立 `fetch`/`XHR`、订单恢复接口等），网关自动生成单次 `submission_key = 'srv_' + randomUUID()` 继续放行，**绝不因缺少该头返回 `400`**；仅当客户端显式提交重复的 `Idempotency-Key` 时，按 `(workspace_id, user_id, submission_key)` 执行幂等回放（同摘要返回首次 `job` 与回执，异摘要返回 `409`）；进程内 `pi-embedded` 工具调用按 `(sessionId, turnId, toolCallId)` 派生确定性幂等键。
2. **先落库后返回 `202` + 解耦桌面 `24/32` 上限（修复 P0-2 Part 1）**：
   - 注入 `scheduler` 后，`HttpJobs.hasCapacityFor` 改为委托 `scheduler.hasQueueCapacity(scope)`（默认全局在途排队上限 `256`、单空间 `32`，超限返回 `429 Retry-After: 2`），**避免排队等待槽位的请求占满桌面 `activeNodes = 24 / active = 32` 池导致误伤其他租户**；
   - `accept()` 先在短 PG 事务内校验权限并写入 `cloud_jobs`（同步路由如普通新建项目亦按第 5.3 节事务执行），提交成功后才 `executor.submitJob`、`setImmediate` 与返回 `202 { jobId, job, ...receipt }`；PG 不可用返 `503` 且清理暂存文件。
   - **封堵提前执行旁路**：将 `server/index.ts:3012-3024` 的 Agent `prepareReceipt` 拆分为「仅分配 `sessionId/messageId` 回执」，把真实 `agentRuntime.startMessage` 延迟到 `HttpJobs.execute` 获取调度上下文之后执行；云端对 `wait=1`（经核查全仓仅 `cli/client.ts:356` 使用，Web UI 不使用）统一返回 `400 cloud_async_required`。
3. **细粒度 `work_units` 与单调递增进度**：
   - 父 `cloud_jobs` 负责组织工作流 DAG，**不占用子操作资源槽**；`server/workflows/executor.ts:4414-4450` 并行子节点、多图批次、原生 Agent 模型轮次、上传转码与拼接在真正发起上游调用或派生 FFmpeg 进程前获取对应 `work_units`（同一次拼接/转码只获取一次 FFmpeg 槽，绝不父子嵌套互锁）；
   - 新增保留 `queued` 状态的进度更新方法（避免 `executor.ts:758-761` `reportProgress` 过早把排队任务改为 `running`），并持久化跨重启单调递增 `seq`；终态先原子写 `cloud_jobs` 快照再广播 `finishJob`。
4. **任务查询与导出归档持久化**：
   - `server/index.ts:2071-2102` 列表、详情、取消、下载均先校验 Session、空间、`?projectId=` 与归属权（`import` / `template-project` 私有随机 scope 额外校验提交人 `user_id` 匹配，越权一律 `404`），并合并内存与 `lookupPersistedJob`；导出 ZIP 在云端存入 S3 私有前缀并在 `cloud_jobs.archive_meta_json` 记录对象引用、文件名、尺寸与过期时间，重启后下载仍有效且支持 `HEAD / Range`。

### 9.2 无超卖的资源租约与「执行槽 vs 账单冻结」严格解耦（修复 P0-2 Part 2）

`cloud/queue/pg-job-scheduler.ts` 使用单连接 `READ COMMITTED` 事务，**先锁 `resource_limits` 配置行，再用独立语句精确统计活跃槽位**，彻底消除并发超卖：

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT capacity FROM resource_limits WHERE resource_class = $1 FOR UPDATE;

WITH candidate AS (
  SELECT u.id
  FROM work_units u
  JOIN workspaces w ON w.id = u.workspace_id
  JOIN cloud_jobs j ON j.workspace_id = u.workspace_id AND j.id = u.job_id
  JOIN resource_limits r ON r.resource_class = u.resource_class
  WHERE u.resource_class = $1
    AND u.status = 'queued'
    AND u.id = ANY($3::text[])
    AND w.status = 'active'
    AND j.status = 'running'
    AND j.cancel_requested_at IS NULL
    AND j.worker_id = $2
    AND j.lease_until > clock_timestamp()
    AND (SELECT count(*) FROM work_units a
         WHERE a.resource_class = $1 AND a.status = 'running' AND a.lease_until > clock_timestamp()) < r.capacity
    AND (SELECT count(*) FROM work_units b
         WHERE b.resource_class = $1 AND b.workspace_id = u.workspace_id
           AND b.status = 'running' AND b.lease_until > clock_timestamp())
        < CASE WHEN $1 = 'ffmpeg' THEN w.max_ffmpeg_slots ELSE w.max_concurrent END
  ORDER BY u.priority ASC, u.created_at ASC, u.id ASC
  LIMIT 1
  FOR UPDATE OF u SKIP LOCKED
)
UPDATE work_units u
SET status = 'running', worker_id = $2, epoch = epoch + 1,
    lease_until = clock_timestamp() + interval '45 seconds'
FROM candidate c
WHERE u.id = c.id AND u.status = 'queued'
RETURNING u.id, u.epoch, u.lease_until;
COMMIT;
```

- **唤醒与续租**：排队单元每 `1.5s` 重试或由事务提交后触发的 `NOTIFY cloud_job_freed` 即时唤醒；活跃父任务与 `work_units` 每 `15s` 按 `(id, worker_id, epoch)` 条件续租 `45s`。
- **关键解耦（杜绝永久占槽死锁）**：当长耗时视频任务因轮询超时抛出 `VideoPendingError` 转入 `waiting`（`http-jobs.ts:352`），或因网络失联进入 `charge_operations.state = 'unknown'` 时，本地已不再占用 HTTP 轮询或 FFmpeg 进程——调度器**立即调用 `releaseDetached()` 将 `work_units.status` 置为 `'detached'` 并释放并发槽位**；未决资金仍由 `charge_operations` 与 `workspace_quotas.reserved_micro` 严格冻结，后台恢复轮询走独立有界低频读通道，**绝不会因 2 笔超时视频订单锁死整个空间或全服并发池**！

### 9.3 取消、崩溃恢复矩阵与默认并发配额

| 崩溃/异常窗口 | 恢复动作 | 绝对禁令 |
| :--- | :--- | :--- |
| `202` 后 `setImmediate` 前或 `queued` 失闭包 | 启动扫描 `queued`，按受支持 `spec` 版本重建输入并校验 `expectedRevision`；若依赖已清理的上传暂存文件则置 `error / INPUT_UNAVAILABLE` 提示重试 | 禁止永久悬挂，禁止序列化 JS 闭包 |
| `running` 租约过期 / 进程异常退出 | 启动及周期扫描 CAS 接管递增 `epoch`，将过期 `work_units` 置 `'detached'` 释放槽位；同时巡检关联 `charge_operations`：仅确认从未进入 `dispatching` 时才 `RELEASE` | 禁止仅凭 `job` 异常直接退款 |
| 已发出但无 `taskId` 或扣费结果不明 | 置 `charge_operations.state = 'unknown'`，前端展示「账单核对中」，按原 Key、幂等键或管理员对账命令核实 | 禁止无依据自动重发或自动免费退款 |
| 已有项目订单（`pending` / `succeeded` 未落盘） | 读 `project.json` 的 `videoOrders / imageOrders`，持项目锁调用幂等 `executor.recoverVideoOrder` / `recoverImageOrder`（按 `accountHash` 匹配 `assigned/draining` 原 Key），走原有回执、确定性 `take-<order.id>`、云资产发布与 `QuotaLedger.settle` | 禁止绕开 `WorkflowExecutor` 直接调裸 Provider；严格遵守 `replaceOwner`、`clearIfPending`、`finishRecovered` 契约（`server/AGENTS.md`） |
| 成片已落盘但终态广播前退出 | 按 `take`、`asset_versions(live)` 与操作表修复 `cloud_jobs` 快照，客户端重连读最新快照；已结算仅补交付 | 禁止重复写 `take` 或二次扣费 |
| 取消请求与上游接单并发 | 先落 `cancel_requested_at` 再触发 `AbortController`；未派发则 `RELEASE`，已接单则关闭本地等待并允许后续恢复 | 禁止把本地 `cancelled` 等同于上游未扣费 |

| 资源池 (`resource_class`) | 全局并发上限（4C8G / 8C16G 推荐） | 单 Workspace 默认并发上限 | 单 Workspace 排队上限 |
| :--- | :--- | :--- | :--- |
| **`ffmpeg`**（拼接 / 上传转码 / 抽帧） | `OPENTV_CLOUD_MAX_FFMPEG = 2`（8C 设 `4`） | `workspaces.max_ffmpeg_slots = 1` | 共享单空间总排队上限 `32` |
| **`remote`**（MaaS 真实上游调用） | `OPENTV_CLOUD_MAX_REMOTE = 20` | `workspaces.max_concurrent = 2` | 全局总排队上限 `256` |


---

## 10. 前端最小侵入适配、草稿隔离、200MiB 上传分级与打包预算合规

### 10.1 网关 SSR 认证页 + SPA 懒加载状态胶囊

1. **网关托管 `/auth/*` 页面（`0 B` SPA 首屏体积增量 + 零 `od/no-cjk-literal` 违规）**：
   - `/auth/login`、`/auth/signup` 由 `cloud/auth/pages.ts` 读取 `cloud/auth/locales/{en,zh}.json` 服务端直出轻量暗色系 HTML/CSS，完全不打入 `web/dist` 首屏分包，保障 `desktop/scripts/budgets.cjs` 的 `entryJs <= 1,140,000 B` 与 `entryCss <= 255,000 B`。
   - 未登录浏览器直接访问 `/` 或 `/projects/*` HTML 时，网关返回 `302 -> /auth/login?next=...`；会话过期导致 `/api/*` 返回 `401 { code: 'cloud_auth_required' }` 时，`web/src/api/transport.ts:105-136` 仅在非宿主挂载（`!isApiMounted()`）且非桌面模式下识别该精确 `code`，中止旧轮询且单次防抖跳转 `/auth/login`（**绝不对供应商 401、余额不足 402 或 PG 503 误跳登录，且不重放写请求**）。
2. **HTML 注入标记与 `/api/cloud/session` 会话启动**：
   - `server/index.ts:3552-3568` 在授权后的 HTML 注入固定 `data-opentv-cloud="1"` 标志、固定策略快照及当前用户偏好（来自 PG），先于 SPA 启动；本地/桌面构建缺该标志时，`web/src/api/client.ts` 的 `getCloudSession()` 直接返回 `{ cloudMode: false }`（零多余网络请求）。
   - 云模式下 `GET /api/cloud/session` 返回 `{ cloudMode: true, user: { id, email, displayName }, workspace: { id, name, kind }, capabilities, quota: { balanceMicro, reservedMicro, dailyRemainingMicro, currency: 'CNY' } }`（所有 `micro` 金额均为十进制整数字符串）。
   - `web/src/store/useAppStore.ts:1804-1891` 启动并发请求在云模式下直接以 session 适配身份，跳过本机 OpenDesign 账户与 CLI Agent 探测；顶栏通过 `lazyWithRetry` 懒加载 `<CloudWorkspacePill />`（展示用户、空间、余额与 `POST /auth/logout` 退出按钮），并在云模式下隐藏「链接本地文件夹」、本机路径展示、本地 CLI Agent / 本地 H3 / 本地语音模型入口及全局 API Key 表单（替换为只读「空间专属算力通道已就绪」状态）。

### 10.2 同源多账号本地草稿隔离与异常体验兜底

- `web/src/store/useAppStore.ts:1152-1161` 现有的 `local/homeDraft`、`localStorage` 偏好、最近项目与同步队列在云模式下必须按稳定的 `cloud:${user.id}:${workspace.id}` 前缀分区；执行退出登录或切换账号时清空内存 store、断开 SSE/Agent 流订阅、递增会话代次以丢弃晚到的旧响应，确保同浏览器换号**零草稿回显泄露**（`X-OpenTV-Account-Scope` 仅作旧协议字段，严禁充当云租户凭证）。
- SSE 断线重连先验会话再拉取最新项目、任务与余额；前端界面明确区分「排队中」「等待供应商生成」「账单核对中」「仅交付失败可重试」「素材暂不可用」「`expectedRevision` 画布冲突（保留本地编辑并提供重载）」「导出包已过期」。

### 10.3 桌面与云端统一 `200 MiB` 视频上传解锁及 Harness 合规

1. `web/src/utils/composerFiles.ts`：保留 `MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024` 兼容导出，新增 `MAX_VIDEO_UPLOAD_FILE_BYTES = 200 * 1024 * 1024` 与 `maxUploadBytesForFile(file)`（识别 `video/*` 或 `.mp4/.mov/.webm/.mkv/.m4v/.avi` 返回 `200 MiB`，其余保持 `50 MiB`）。
2. `web/src/components/home/HomeView.tsx:472,491` 与 `web/src/components/agent/AgentPanel.tsx:896,909`：**在桌面本地与云端统一切换至 `maxUploadBytesForFile(file)`**（让桌面端也与 `shared/aiapbot-models.ts:11` 200 MiB 视频超分对齐），并用 `useI18n()` 字典替换行内 CJK 三元字面量；同步更新 `web/src/i18n/{en,zh}.ts` 与 `web/src/i18n/template-media.ts` 四语种大小超限提示。
3. 严格通过 `npm run lint:ui && npm run lint:icons`（图标全部从 `open-design-ui/icons/<name>` 直接子路径导入）、`od/no-raw-fetch`、`od/no-cjk-literal`、`od/no-locale-branch`；云端默认关闭遥测（`OPENTV_TELEMETRY=0`），若为 `<CloudWorkspacePill />` 注册埋点须同步更新 `shared/tracking-registry.ts`、`docs/TRACKING.md` 与 `tests/tracert-tracking.test.ts`，零 PII。

---

## 11. Docker Compose（含角色初始化与自动迁移）+ Nginx 部署与管理员 CLI

### 11.1 多阶段 `docker/Dockerfile` 与 `.dockerignore`（完整静态依赖拷贝）

```dockerfile
# Stage 1: 构建前端静态产物 web/dist
FROM node:22.19-bookworm-slim AS builder
WORKDIR /app
ENV OPENTV_SKIP_YTDLP_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --include=optional
COPY . .
RUN npm run build

# Stage 2: 精简生产运行时（内置 FFmpeg / ffprobe、根生产依赖与独立 cloud 子包依赖）
FROM node:22.19-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    OPENTV_SKIP_YTDLP_DOWNLOAD=1 \
    OPENTV_TELEMETRY=0

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --include=optional && npm cache clean --force

COPY cloud/package.json cloud/package-lock.json ./cloud/
RUN npm --prefix cloud ci --omit=dev && npm cache clean --force

COPY shared ./shared
COPY server ./server
COPY scripts/local-h3/weights.mjs scripts/local-h3/fl2va.json scripts/local-h3/h3-ncnn.json ./scripts/local-h3/
COPY mcp/turn-bridge.ts ./mcp/
COPY examples/short-drama-neon-rain ./examples/short-drama-neon-rain
COPY examples/comic-drama-cyber-changan ./examples/comic-drama-cyber-changan
COPY cloud ./cloud
COPY templates ./templates
COPY skills ./skills
COPY --from=builder /app/web/dist ./web/dist

RUN mkdir -p /data/opentv/.users /data/opentv/workspaces /data/opentv/config \
    && echo '{}' > /data/opentv/config/empty-readonly.json \
    && chmod 444 /data/opentv/config/empty-readonly.json \
    && chown -R node:node /data/opentv
USER node
EXPOSE 41730
CMD ["node", "--experimental-strip-types", "cloud/entry.ts"]
```

- **根 `.dockerignore` 必选清单**：排除 `.git`、`**/node_modules`、`**/dist`、`**/.env*`、`.opentv.json`、`docker/data`、`**/*.log`、`.e2e-artifacts`、`examples/image.png`、`examples/source.mp4` 及任何本地密钥与测试媒体。
- 上述精确拷贝覆盖 `server/providers/local-video.ts:9` → `scripts/local-h3/*`、`server/agents/hermes-session.ts:7` → `mcp/turn-bridge.ts` 以及 `server/example-previews.ts:24` / `server/interactive/video-synth.ts:449` 读取的两个官方示例子目录（拷贝不代表对外开启本地模型或外部 Agent）。

### 11.2 PG 最小权限角色初始化脚本 + 一键可启动 `docker/docker-compose.cloud.yml`（修复 P0-3）

新增 `docker/postgres-init/00-roles.sh`（首次空卷初始化自动执行，确保 `opentv` 运行角色与 `quota_ledger` 仅追加权限从 Day 1 生效）：

```bash
#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
      CREATE ROLE opentv LOGIN PASSWORD '${OPENTV_DB_APP_PASSWORD}';
    END IF;
  END
  \$\$;
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  GRANT USAGE ON SCHEMA public TO opentv;
  ALTER DEFAULT PRIVILEGES FOR ROLE ${POSTGRES_USER} IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO opentv;
  ALTER DEFAULT PRIVILEGES FOR ROLE ${POSTGRES_USER} IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO opentv;
EOSQL
```

（注：`cloud/migrations/001_init.sql` 末尾同时显式执行 `REVOKE UPDATE, DELETE ON TABLE quota_ledger FROM opentv;` 与 `GRANT SELECT, INSERT ON TABLE quota_ledger TO opentv;`，以双保险确保不可变账本约束。）

```yaml
services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: opentv_bootstrap
      POSTGRES_PASSWORD: ${POSTGRES_BOOTSTRAP_PASSWORD:?required}
      POSTGRES_DB: opentv_cloud
      OPENTV_DB_APP_PASSWORD: ${OPENTV_DB_APP_PASSWORD:?required}
    volumes:
      - ./data/pgdata:/var/lib/postgresql/data
      - ./postgres-init:/docker-entrypoint-initdb.d:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U opentv_bootstrap -d opentv_cloud"]
      interval: 5s
      timeout: 3s
      retries: 10

  opentv-migrate:
    build:
      context: ..
      dockerfile: docker/Dockerfile
    restart: "no"
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      DATABASE_URL: postgresql://opentv_bootstrap:${POSTGRES_BOOTSTRAP_PASSWORD}@postgres:5432/opentv_cloud
    command: ["node", "--experimental-strip-types", "cloud/admin-cli.ts", "migrate"]

  opentv-cloud:
    build:
      context: ..
      dockerfile: docker/Dockerfile
    restart: unless-stopped
    depends_on:
      opentv-migrate:
        condition: service_completed_successfully
    ports:
      - "127.0.0.1:41730:41730" # 容器内监听 0.0.0.0:41730，宿主机仅发布到 127.0.0.1 回环
    env_file:
      - .env.cloud
    volumes:
      - ./data/opentv/workspaces:/data/opentv/workspaces
      - ./data/opentv/.users:/data/opentv/.users
    mem_limit: 4g
    stop_grace_period: 60s
    init: true
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:41730/api/health?media=0').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 5s
      start_period: 20s
      retries: 3
```

- 宿主机首次部署前按 `node` UID/GID（`1000:1000`）预建 `./data/opentv/workspaces` 与 `./data/opentv/.users`；镜像内置只读 `/data/opentv/config/empty-readonly.json`（`chmod 444`）不被绑定挂载遮盖，彻底杜绝运行期落盘明文密钥。
- `opentv-cloud` 运行容器**只持有低权限 `opentv` 密码**（位于 `.env.cloud`），不接触 `POSTGRES_BOOTSTRAP_PASSWORD`（仅通过部署环境或 `--env-file .env.bootstrap` 传给 `postgres` 与 `opentv-migrate`）。

### 11.3 宿主机现有 Nginx / 云 SLB 反向代理模板与 `.env.cloud` 契约

```nginx
# 置于固定 server_name 的 HTTPS server 块内，未知 Host 默认拒绝
location / {
    proxy_pass http://127.0.0.1:41730;
    proxy_http_version 1.1;

    # 1. 覆写权威转发头并清空客户端伪造的 Forwarded 头（对齐 guardApiRequests）
    proxy_set_header Host $host;
    proxy_set_header Forwarded "";
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;

    # 2. 兼容 512 MiB ZIP 导入（+1 MiB multipart）并关闭请求体落盘缓冲；
    #    普通 JSON / 视频 200 MiB 上限由网关按路由流式字节计数精确把控
    client_max_body_size 513m;
    proxy_request_buffering off;

    # 3. 保障 SSE (/api/events & 项目内置 Agent 流) 实时推送不断流
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

**`.env.cloud` 必需变量清单**（启动时缺任一关键项或与 `resource_limits` 不一致立即 Fail-Closed 退出）：
- `OPENTV_PUBLIC_ORIGIN`、`OPENTV_TRUSTED_ORIGINS`、`OPENTV_PROVIDER_MODE=maas-only`、`OPENTV_TELEMETRY=0`、`OPENTV_BILLING_TZ=Asia/Shanghai`
- `OPENTV_MASTER_KEY`（32 字节 Base64）、`OPENTV_OTP_PEPPER`、`OPENTV_ADMIN_TOKEN`
- `DATABASE_URL=postgresql://opentv:<OPENTV_DB_APP_PASSWORD>@postgres:5432/opentv_cloud`
- `OPENTV_PROJECTS_DIR=/data/opentv`、`OPENTV_CONFIG_PATH=/data/opentv/config/empty-readonly.json`
- `S3_ENDPOINT`、`S3_REGION`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`、`S3_PUBLIC_ORIGIN`、`OPENTV_S3_REDIRECT_READS=auto`、`OPENTV_CLOUD_EVICT=0`
- `SMTP_HOST`、`SMTP_PORT`、`SMTP_SECURE=1`、`SMTP_USER`、`SMTP_PASS`、`SMTP_FROM`
- `OPENTV_CLOUD_MAX_FFMPEG=2`、`OPENTV_CLOUD_MAX_REMOTE=20`、`OPENTV_LOCAL_CACHE_MAX_GB=30`

### 11.4 白名单脱敏日志、管理员 CLI 与优雅停机

1. **白名单结构化 JSON 日志**：仅输出允许字段（`ts`, `level`, `reqId`, `wsId`, `userId`, `jobId`, `maasJobId`, `status`, `latencyMs`, `errorCategory`），拒绝原始异常栈、用户 Prompt、本地路径、签名 URL 与认证头，并叠加密钥/Cookie 正则抹除。
2. **管理员 CLI（`docker compose -f docker/docker-compose.cloud.yml exec opentv-cloud node --experimental-strip-types cloud/admin-cli.ts <cmd>`）**：
   - `migrate`（由迁移凭据运行）、`smoke-s3-cors`（实测桶签名 + CORS 探活）
   - `keys import --stdin` / `keys stats` / `keys rotate --workspace <wsId>`
   - `invites create --count 10 --grant-cny 50 --daily-cny 20 --note "种子批次1"` / `invites list` / `invites revoke --hint <prefix>`（前缀命中多行时拒绝撤销）
   - `quotas grant --workspace <wsId> --amount-cny 100 --op-id <uniqueId> --reason "追加额度"` / `quotas ledger --workspace <wsId>` / `quotas audit`
   - `users list` / `users suspend --email <email>`（立即通过 PG `NOTIFY` + 删库失效其全部会话与 SSE）
   - `jobs list --status error` / `jobs recover-orphans` / `jobs reconcile --op <opId> --evidence <ref>`（严禁批量将 `unknown` 直接改免费）
3. **优雅停机（`SIGTERM`）**：先切 `/api/health` 为 `503` 并停止领取新 `work_units` → 停止外层监听新连接并通知 SSE 断开 → 在 `stop_grace_period: 60s` 内排空在途请求与短事务写盘 → 调用 `coreHandle.close()` → 关闭 PG 连接池；强停后的未决订单由第 9.3 章启动恢复接管。

---

## 12. 安全红线、回滚降级预案、分期切片（M1–M4）与最小反例验收标准

### 12.1 六条不可妥协的安全与工程红线

1. **零跨租户越权（IDOR = `404`）**：跨空间访问 REST `/api/projects/:id/*`、SSE `/api/events?projectId=...`、`/api/jobs/:jid`（含导入随机 scope）、`/video-orders/:orderId/recover`、ZIP 导出与翻拍/交互剧路由一律返回 `404`。
2. **零宿主机命令执行与全局串扰**：`CloudRoutePolicy` 白名单防火墙 + 三项 `killSwitches: false` + 服务端强制 `opentv-native` 三重封死 `/api/agents/custom` 与外部 CLI Agent；`/api/settings` 与模型缓存 100% 租户隔离。
3. **SSRF 与云元数据防护不降级**：`safeDownloadToFile()` 继承 `public-ip.ts` 私网/环回/Fake-IP/云元数据（`169.254.169.254`、`100.100.100.200`）拦截与 DNS Pinning；S3 客户端仅允许配置固定端点。
4. **ZIP 导入防穿越与防炸弹**：严格复用 `server/projects/archive.ts` 大小上限、相对路径校验与禁符号链接，解压限定在 `workspaces/<wsId>/<projId>`。
5. **零明文密钥落盘与零 Harness 违规**：容器只读空配置零密钥；PG 仅存 AES-256-GCM 密文；`cloud/**/*.ts` 100% 零 `od/no-cjk-literal`、`od/no-raw-fetch`、`od/no-api-path-literal`、`od/no-process-env` 违规，**`oxlint-suppressions.json` 零增长**。
6. **桌面端零回归与超大文件只减不增**：根 `package-lock.json` 零新增云端生产包；`server/index.ts`、`projects/store.ts`、`providers/store.ts`、`workflows/executor.ts` 净行数 `<= 0`；`desktop` prod 与 `test` 双构建 `mainStartup <= 210,000 B`。

### 12.2 故障降级与回滚预案（Rollback & Degradation Playbook）

1. **S3/CORS 异常降级**：将 `OPENTV_S3_REDIRECT_READS=0` 与 `OPENTV_CLOUD_EVICT=0` 重启容器即回退同源 `206` 缓存流；若对象存储暂不可用，仅读已校验本地缓存，缺失项返 `503`，绝不把未同步对象伪报已备份。
2. **异常租户与子 Key 紧急止血**：`admin-cli users suspend` 秒级删库并 `NOTIFY` 断其 SSE；`keys rotate --workspace <wsId>` 无损热切新子 Key 并将旧 Key 置 `draining` 保留在途恢复；断库期间拒绝使用过期缓存放行任何写/付费操作。
3. **一致性备份与恢复演练**：每日及发版前停写排空，记录检查点，执行 `pg_dump -Fc` 上传备份桶并同步快照 `workspaces/` 下项目 JSON/画布/`assets-index.json`/`.users`（S3 桶开版本控制，主密钥独立离库保管）；发版前须在隔离环境完整演练恢复并校验账本守恒、双租户隔离与导出重导入（实测记录 RPO/RTO）。
4. **版本回退与本地零污染**：数据库迁移严守「先增字段/兼容读 → 灰测验证 → 后收缩」；版本回退前先停写排空再回切兼容 schema 的旧镜像；桌面端与 `npm start` 完全绕过 `cloud/*` 路径，严禁将桌面进程直接挂载云数据卷。

### 12.3 按依赖排序的施工切片（M1 → M4）与最小反例矩阵

所有新增功能坚持先写失败测试再实现；测试须隔离 `HOME`、`USERPROFILE`、`CLAUDE_CONFIG_DIR`、`OPENTV_HOME`、`OPENTV_CONFIG_PATH`、`OPENTV_PROJECTS_DIR` 与显式 `homeDir`，禁止遥测与真实付费外呼。

| 阶段切片 | 精确文件边界与依赖 | 关键放行证据 |
| :--- | :--- | :--- |
| **M1：流式媒体全链路与核心层零膨胀薄钩子** | `server/cloud-contracts.ts`、`server/routes/asset-upload.ts`、`server/projects/archive-upload.ts`、`server/providers/safe-download.ts`、`aiapbot*.ts`、`server/index.ts`（净减 ~90 行并修 `L326`）、`ProjectStore`、`ProviderService`、`HttpJobs`、`composerFiles.ts`、`HomeView.tsx`、`AgentPanel.tsx`、`template-media.ts`。云能力默认关闭 | 200 MiB 上传与 500 MiB 下载子进程堆/RSS 验收达标；既有本地与 hosted 测试全绿；`npm run verify`、`typecheck` 与 prod/test 双桌面预算全绿。M1 契约稳定后可并行开展 M2 与 M3 的 `s3-client.ts` |
| **M2：`cloud/` 控制面、认证防火墙、子 Key 池与双轨账本** | `cloud/{package.json,package-lock.json,tsconfig.json}`、`cloud/migrations/001_init.sql`、`cloud/auth/{locales/*,pages.ts,service.ts}`、`cloud/route-policy.ts`、`cloud/config.ts`、`cloud/keys/*`、`cloud/billing/{tariffs.json,quote.ts,ledger.ts}`、`cloud/admin-cli.ts`（依赖 M1） | 真实隔离 PG16 双连接验证抢兑邀请码、终态互斥、跨日回冲、错误 OTP 独立计数、子 Key 轮换与 `opentv` 低权角色禁改 `quota_ledger`；全量通过 `npm run verify` 零新增抑制项 |
| **M3：清单驱动 S3 存储、Workspace 隔离与 `HttpJobs` PG 调度器** | `cloud/storage/{s3-client,asset-storage,project-repo,workspace-registry}.ts`、`cloud/queue/pg-job-scheduler.ts`、归档与恢复适配（依赖 M1、M2） | 下表 `tenant-boundary`、`create-publish`、`scheduler`、`asset-lifecycle` 反例全绿；验证超时视频释放 `work_units(detached)` 不锁死空间但保留资金冻结 |
| **M4：前端云端胶囊、草稿隔离与一键 Docker + Nginx 交付** | `cloud/entry.ts`、`web/src/api/{client,transport}.ts`、`useAppStore.ts`、`<CloudWorkspacePill />`、`en.ts/zh.ts`、`docker/{Dockerfile,postgres-init/00-roles.sh,docker-compose.cloud.yml,nginx.opentv.conf.example,.env.cloud.example}`、`.dockerignore`（依赖 M1–M3） | 本地、mounted、云端三模式回归；四语种与换号草稿隔离截图；空卷 `docker compose up` 自动建角色、自动迁移、宿主机反代全链路冒烟与备份恢复演练通过 |

**最小反例验收矩阵（`cloud/tests/*.test.ts`，要求真实隔离 PG16，缺库即失败）**：

| 用例集 | 核心必过断言 |
| :--- | :--- |
| **`tenant-boundary`** | A/B 双租户互访 REST/SSE/复制源/归档/任务/导入随机 scope/订单恢复全 `404`；封禁路由 `403`、未知路由 `404`；显式指定外部 CLI Agent 或旧会话改选均无法派生外部进程；换账号后 HTML、`/api/settings`、草稿与模型目录缓存完全隔离 |
| **`create-publish`** | 新建/ZIP/模板准备期并发 `listProjects` 与读取均无半成品；建项失败零泄漏目录且不发成功事件；提交成功后瞬时可读且 SSE 必达；冻结用户后活跃 SSE 立即断开 |
| **`quota-and-idempotency`** | 同邀请码并发仅 1 人成功；未带 `Idempotency-Key` 的 `createProject` / `remake` 请求正常成功（非 `400`），带重复键同摘要回放、异摘要 `409`；`tariffs.json` 覆盖全模态 CNY 预留结算且未定价模型拒绝付费；批内部分成功/未知/未发精准守恒，跨午夜释放仅冲原业务日；`draining` 原 Key 无损恢复订单、超分新 Key 走文件分支 |
| **`scheduler-decoupling`** | 双连接抢占最后一槽与同时间戳零超卖；A 提交 30 个排队任务既不触发 `24/32` 内存 `429` 也不阻塞 B；A 遇 2 笔 `VideoPendingError` 进入 `waiting` 后立即释放 `work_units(detached)`，A 仍可继续发起新节点且原资金保持冻结；排队取消、旧 `epoch` 拒写回、崩溃重启按订单幂等恢复不双扣全过 |
| **`asset-lifecycle`** | 同空间并发上传严格守 `10 GiB` 上限；`saveAsset`/`deleteAsset` 零无效 S3 回源；缓存驱逐后列表/复制/FFmpeg 拼接/ZIP 导出再导入哈希一致；`HEAD` 返 `200/404`（不发 `302`），`OPENTV_S3_REDIRECT_READS=auto` CORS 探活通过跳 `302`、失败降级同源 `206` |
| **`deployment-and-harness`** | `npm run verify` 零新增 `oxlint-suppressions.json`；空卷首次 `docker compose up` 自动执行 `00-roles.sh` + `opentv-migrate` + `opentv-cloud` 健康就绪；`opentv` 运行角色尝试 `UPDATE/DELETE quota_ledger` 被 PG 拒绝；ZIP 512 MiB 边界、SSE、`SIGTERM` 优雅停机与成套备份恢复演练通过 |

**全量门禁命令**：

```bash
node --experimental-strip-types --test tests/project-hosted-isolation.test.ts tests/request-guard.test.ts tests/safe-download.test.ts
node --experimental-strip-types --test tests/aiapbot-video-upscale.test.ts tests/aiapbot-image-recovery.test.ts tests/aiapbot-workflow-video.test.ts tests/streaming-media-limits.test.ts
npm --prefix cloud ci
npm --prefix cloud run typecheck
npm --prefix cloud test
node scripts/precommit.mjs
npm run verify
npm run typecheck
npm run lint:ui && npm run lint:icons
npm run build && npm --prefix packages/opentv run build
npm run test:offline
npm --prefix desktop run typecheck && npm --prefix desktop run test:tools && npm --prefix desktop run test:updates
node --experimental-strip-types --test desktop/scripts/startup.test.mjs
(cd desktop && node scripts/build.mjs && node scripts/smoke-main.mjs && node --experimental-strip-types scripts/check-budgets.mjs)
(
  export OPENTV_API_ENV=test
  export OPENTV_TEST_ENDPOINTS='{"api":"https://api.example.invalid","link":"https://link.example.invalid","web":"https://web.example.invalid","go":"https://go.example.invalid","prism":"https://prism.example.invalid"}'
  cd desktop && node scripts/build.mjs && node scripts/smoke-main.mjs && node --experimental-strip-types scripts/check-budgets.mjs
)
docker compose -f docker/docker-compose.cloud.yml config --quiet
docker compose -f docker/docker-compose.cloud.yml build opentv-cloud
```

### 12.4 Phase 1 → Phase 2 平滑扩容检查表

每次演进切换均保留可回读旧数据与回滚路径，不推翻核心业务层：
1. **托管数据库**：在阿里云 RDS / 腾讯云 PostgreSQL 预演角色、迁移、事务锁与时区后切换 `DATABASE_URL`；
2. **浏览器直传与 CDN**：开放 `/api/cloud/projects/:id/assets/presign` 与 `/commit`（校验归属、容量与摘要），并将 `S3_PUBLIC_ORIGIN` 切为 CDN 鉴权域名（自动同步至 CSP `connect-src`）；
3. **无状态横向扩 Worker**：将 `ProjectMetaRepository` 切换至 `PgJsonbProjectRepository`，以 `--mode=worker` 在多台云主机扩展受租约约束的 FFmpeg / 异步 Worker，借 PG `LISTEN/NOTIFY` 跨节点同步 SSE 与会话撤销；
4. **商业化与生态扩展**：接入 `RemoteApiSubKeyProvisioner` / 支付回调幂等入账 `QuotaLedger.grant()`、团队 RBAC、OAuth/SSO 与 `mcp_pat_tokens` 租户级远程 `/mcp`，持续保持 `opendesign-tv://`、`.opendesign-tv.zip`、桌面标识、密钥服务与本地工具名 100% 兼容。
