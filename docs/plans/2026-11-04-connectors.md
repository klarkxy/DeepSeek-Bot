# 连接器（Connectors）

日期：2026-11-04。代码：`ds-bot/src/host/connectors/`（`catalog.js` 目录、`oauth.js` 登录、`gateway.js` 本地网关、`mail/` 邮箱、`index.js` 引擎），客户端 `src/client/connectors.js`，端点在 `src/host/channel.js` 的 `connector-*` / `mail-*`。

## 目录

`catalog.js` 是一个纯数据数组，一项一个服务：`{ id, name, category, about, remote?: { url }, auth, headers?, whoami? }`。`about` 是自己写的一句话，不抄官网。`auth` 四种：`none`（免登录）、`oauth`（MCP OAuth，`client` 指定已知的公开客户端，`token: true` 同时接受贴令牌）、`key`（密钥放 header 或 query 参数，`keyUrl` 指路去哪里拿）、自定义项（用户加的地址或命令）。GitHub 保留原来的样子：`mcp__github__*` 工具名不变、`GITHUB_TOKEN` 不变、贴令牌流程不变。行内图标优先使用 `connector-marks.js` 的服务标记（含已注明来源的产品 logo）；没有标记的自定义项用按 id 取色的首字母块。

## 登录

OAuth 登录的顺序是定的：目录里写的客户端 → CIMD → DCR → 让用户填 client。CIMD（client metadata document，`https://dsbot.app/oauth/client.json`）只在回环监听拿到固定端口 38517 时用，因为文档里登记的回调是 `http://127.0.0.1:38517/callback`；拿不到就落到 DCR：按本次的回调地址注册，地址变了或 client secret 过期就重新注册。都不行的（Asana、Box、HubSpot、Slack 这类要先在服务商注册的）显示 client 表单。发现元数据走三段：未认证请求拿 `WWW-Authenticate` → 受保护资源元数据（含 well-known 回退）→ AS 元数据；老服务器（如 Atlassian）没有资源文档时退回 MCP 源站查 AS 元数据。授权请求带 PKCE（S256）、`state` 和 `resource`；贴回的地址校验 `state`，贴裸 code 时用本次的 state。GitHub 走设备码（`client_id` + scope 换 `device_code`，轮询时遵守 `slow_down`）；`DS_BOT_GITHUB_OAUTH_CLIENT_ID` 为空时只显示令牌表单，和现在一样。

## 网关

凭据永远不进 mcp-client 的配置，因为 `@deepseek-ai/dsh-mcp-client` 只接受静态 headers，没有 OAuth 也没有刷新。所以每个远程连接器在插件进程里挂的是 `http://127.0.0.1:<port>/c/<id>` 加一次性的随机 nonce；网关在转发时才注入真凭据（Bearer、key header 或 key query、目录里的静态 headers），转发 `Mcp-Session-Id`、`MCP-Protocol-Version`、`Accept` 等头，回传 `Mcp-Session-Id`，SSE 原样透传，下游断开就销毁上游。上游 401 且还没回字节时：刷新一次、重试一次；并发 401 共享一次刷新；刷新轮换时写新 refresh token，写失败留旧的；`invalid_grant` 转「需要重新登录」；只读窗口不刷新、只重读密钥。非 https 的上游一律拒绝（本机回环 http 除外，给本地自定义服务器）。每个远程连接器有「Read-only」开关：打开后网关把 `tools/list` 过滤到 `readOnlyHint` 工具，写 `tools/call` 在本地拒绝（批请求整体拒掉），stdio 连接器不显示这个开关。

合并 headers 的顺序是定的：目录条目的静态 `headers` → 自定义条目里用户填的 headers（`$DSH_SECRET_` 引用在这里展开）→ 登录拿到的凭据（OAuth 的 `Authorization: Bearer`，或密钥的 header / query）。所以用户自己填的 `Authorization` 会被 OAuth 令牌覆盖，其余 header 原样保留。令牌代表的是登录得到的那次授权，用户填的同名 header 不该盖过它；要自己控制鉴权就不要打开 OAuth 登录。测试见 `test/connectors-custom-oauth.test.js` 的「the sign-in token wins over a header the user typed」。

## 状态与密钥

密钥在 DS Bot 密钥里，首次写入 `scope: []`（不进任何 Bot shell）：GitHub 仍用 `GITHUB_TOKEN`，其他 `CONNECTOR_<ID>_TOKEN / _REFRESH / _CLIENT_SECRET / _KEY`，邮箱 `MAIL_<地址>_PASSWORD / _TOKEN / _REFRESH`。非密状态在 `state.connectors[id]`（账号、连接时间、client 元信息、token 过期、readOnly、offFor、custom）。令牌变化不触发重挂（指纹不含令牌）。

## 每个 Bot 的开关

默认所有 Bot 都能用已连接的连接器。Bot 详情 → Connectors 逐项关（`offFor`）：按 `mcp__<id>__*` / `mail_` 前缀在 per-agent 工具遮罩里 deny，`tools/change` 时按需重挂，只有 deny 集合变了才动。关掉后该 Bot 看不到工具，也不能再发起新的连接请求。

## Bot 工具和卡片

`list_connectors` 列目录、连接状态和本 Bot 可用性；`request_connector`（id、purpose）在本 Bot 自己的会话里出卡片，按密钥卡同一套规矩：只在私聊、群聊拒绝、只读窗口拒绝、记录 pending 并 `concludeTurn`、连接或取消后回话。`request_secret` 的笔记机制原样复用（`rt.deliver` 带角色标签）。邮箱发送同样复用 `show_view` 的 `form` 卡片：展示可编辑的待发邮件（主题、只读发件人、收件人、抄送、密送、多行正文与附件名和大小），用户可直接修改后点「发送」或「丢弃」。默认每封信都需要确认；左下角规则菜单可设为「允许收件人」「需要批准（默认）」「允许此 Bot 直接发送」或打开「管理规则」（设置 → 连接器 → 邮箱可查看与移除规则）；隐私 Bot 始终需要确认；`mail_draft` 不出卡。

## 邮箱

按地址域名选预设：QQ（含 foxmail）、163、126、Gmail、iCloud、其他（自填主机端口）。163/126 不发 IMAP `ID` 命令会回 Unsafe Login，所以每个账号都带 `ID`（name/version/vendor）。QQ 限频繁登录，一个账号复用一条连接。加账号先登录验证一次（IMAP + SMTP）再保存，验证码错误只报干净的错。工具：`mail_search / mail_read / mail_draft / mail_send / mail_update`，只在有账号时注册。附件保存进 Bot 的工作文件夹，文件名清理防目录穿越；发送的附件限工作文件夹内（realpath 校验），卡片显示名字和大小。Gmail 也支持 Google 登录（Gmail API，`openid + userinfo.email + gmail.modify`），client 由 `DS_BOT_GOOGLE_OAUTH_CLIENT_ID/SECRET` 提供，缺一则按钮隐藏——应用过 Google 审核前只有测试账号能登。不落任何 Google secret 进仓。

## 导入与自定义

自己加的远程服务器可以在添加时打开「Sign in」（`connector-add` 带 `oauth: true`，存成 `custom.oauth`）：`entryFor` 把它当成带 `remote.url` 的 `oauth` 条目，凭据、挂载、401 刷新和行内状态直接复用目录 OAuth 的那一套；没打开的、以及这个开关之前的自定义条目仍是 `custom`，照旧带固定 header 连。命令型自定义服务器没有可以授权的地址，不能打开。服务器不发布 OAuth 元数据时不走浏览器（显示 client 表单，或干脆用固定 header / 密钥）。`custom` 条目过去总被算作「已连接」，现在和目录条目一样按 auth 种类判断（`none` 看有没有保存过，其余看有没有令牌），「只读」开关和连接状态由此才准。

`connector-import-scan` 只读扫 Claude Desktop、Cursor、VS Code 的 MCP 配置（不改源文件），返回名称和 env 名；`connector-import` 把 env 值移进 DS Bot 密钥（`CONNECTOR_<ID>_<ENV>`），配置里留 `$DSH_SECRET_` 引用。自定义 id 从名字派生，唯一、≤32 字符、不占目录 id；能力名校验同样拒绝连接器 id。

## 不做

- ~~不加 Google 的 Gmail/Drive/Calendar MCP（开发者预览条款）~~：这条历史前提已被 2026-11-30 的 GA 接入决定取代，见变更记录；Preview 项目与非官方社区服务仍不加入。不新增任何厂商 logo。
- 不把凭据放进 Bot shell 或 mcp-client 配置；不改 DSH。

## 已知限制

- 浏览器登录只在本机回环；远程浏览器用贴回地址兜底。
- 只读过滤依赖服务的 `readOnlyHint`；没标注的按写处理。
- 邮箱线程按 References/In-Reply-To 关联；Gmail 的「移动」按标签实现。
- Google 登录在应用过审前仅限测试账号。

## 变更

- 2026-11-30：Google 官方 Workspace MCP 已 GA，新增 Gmail、Drive、Docs、Sheets、Slides、Calendar、Chat、Tasks、People 九项远程连接器，以及 Developer Knowledge、Maps Experience、GitLab。Workspace 前八项使用官方 `/mcp/v1self` 兼容端点（People 只有 `/mcp/v1` 且无需表单审批）；这不是只读端点，也不承诺 `/mcp/v1` 的全量工具或表单审批支持。Workspace 默认启用 DS Bot 的 `readOnly` 网关过滤，用户显式设置优先，切换时重挂对应连接器以刷新工具清单；实际只读能力仍依赖上游 `readOnlyHint`。每项 Google OAuth 使用官方列出的独立产品 scopes，`authorizationServer` 使用 `https://accounts.google.com`，目录 scope 覆盖 discovery 的过宽广播，并请求 `offline_access` 与 `access_type=offline`；手动 Web application Client 需勾选 AI-powered agent，Client Secret 仅入 Secrets。Developer Knowledge 与 Maps 使用 `X-Goog-Api-Key`，GitLab 显式声明 `mcp` 单 scope 并沿用 DCR；DCR 注册体同样使用目录生效 scope，不继承 PRM 的广播集。只读过滤在网关逐请求读取开关，切换当下立即拦写，并在实际出站与 401 刷新后重试前再次检查；重挂只负责刷新 mcp-client 缓存的工具清单。目录新增前已存在的同名自定义连接器优先，保留原 URL、状态与 Secrets，并暂时遮蔽官方项，绝不自动迁移或把旧凭据发往新官方地址；用户成功移除该自定义项并确认旧 Secrets 已清除后即可使用官方预置。Mailbox 是独立接入，不与 Gmail MCP 合并。Classroom / Universal Search 仍需 Developer Preview，Keep 官方 MCP 尚未发布，均不加入。本轮只验证公开元数据和本地 mock 流程，未连接真实 Google / GitLab 账号、未读写真实业务数据或调用付费 Maps。

- 2026-11-30 审查返修（独立审查提出，同属本轮未合并变更）：一、升级归属。目录扩容前用户可用 `gmail`/`gitlab`/`developer-knowledge`/`maps-experience` 等 id 添加自定义连接器；为避免旧凭据在升级后被发往官方新地址，最终采用**纯遮蔽、零迁移**（曾考虑的改名迁移因有原子性窗口而废弃）：`entries()` 滤掉被自定义行遮蔽的目录行，`entryFor` 自定义优先，state 与 Secrets 全程原地不动，URL、配置与凭据归属不变；移除自定义行后官方行自然恢复可用。二、出站校验。网关原来在读取请求体时快照 readOnly，排队等 body 或等 401 刷新的写请求可能在用户打开过滤后仍出站；现在改为统一 `writeGuard`：解析后立即拒（快速路径），并在 `sendUpstream` 真正出站前与 401 重试前各再校验一次，命中即本地拒绝应答（`refuseCall`/批拒绝），写请求 fail-closed；`tools/list` 的过滤行为不变。回归含两个交错场景（body 流式传输中翻转开关、401 刷新等待期间翻转开关）。三、连接代际。OAuth 从 `beginSignIn` 起绑定目标、代际与尝试，discovery、DCR/client 持久化、pending 发布、换码和刷新写回都验证同一连接；手动 token/key/Client 写入与 Remove 共用每连接器串行队列，晚到结果不得复活旧凭据或跨到官方地址。普通 `readOnly`/`offFor` 设置变化不算换连接，刷新写回保留最新设置。Remove 只有在旧 Secrets 确认删除后才删除 custom 状态并释放官方 ID；删除失败保留遮蔽、返回可重试错误。回归覆盖 discovery、DCR、换码、刷新、手动 token 写入与删除失败交错。
- 2026-11-08 自定义远程连接器可选 OAuth：`custom.oauth` 存进状态，`entryFor` 回报 `oauth` 并暴露 `remote.url`，凭据/刷新/只读开关复用目录流程；旧的自定义连接器不变。
- 2026-11-04 重写：修正网关把连接器路径和 query 丢到源站根的问题；下游断开销毁上游；只读模式拒批请求；CIMD 存储客户端只在固定端口复用；邮箱附件路径收紧并显示大小；卡片回话与密钥卡同一机制。
- 2026-11-22：纠正「除 GitHub 外都用自绘首字母」的图标描述（#1006），对照 dev 代码校正。
