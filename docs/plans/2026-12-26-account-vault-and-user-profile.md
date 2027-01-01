# 账号保管箱与用户画像

- 日期：2026-12-26
- 相关：[浏览器、搜索、密钥和连接器](2026-10-08-browser-and-secrets.md)、[密钥的静态加密](2026-11-12-encrypted-secrets.md)、[记忆的四种读法](2026-11-09-memory-layers.md)、[记忆撤销与更改记录](2026-11-01-memory-restore.md)、[隐私 Bot](2026-10-27-private-bots.md)

## 为什么

多 Bot 长期运行时，存在两类跨会话身份基础问题：

1. **凭据侧**：原有 `secrets.json` 仅支持面向 Shell 与 MCP 注入的扁平 API Key，无法支持 Bot 自主注册网站账号、生成并保管高强度随机密码、绑定与填入 RFC 6238 TOTP 2FA 以及通过父账号串联 OAuth / SSO 登录。
2. **认知侧**：关于人类主人本人的事实、通用偏好与长期红线分散在各 Bot 自己的 `MEMORY.md` 中，普通 Bot 无法写入团队记忆，自然语言条目也不易确定性覆盖与精确检索。

二者构成数字身份层的**一体两面**：用户画像（明面，可读可搜）与账号保管箱（暗面，零暴露盲操作）在工作流上联动，在存储文件、权限模型与安全门禁上严格物理隔离。同时严守四项架构约束：零 System Prompt 膨胀、零凭据暴露给 LLM、所有账号一视同仁（无邮箱特殊类型）、不改 DSH 上游引擎。

## 已定的行为

### 1. 统一账号模型与静态加密（Account Vault）

- **统一 `Account` 模型与通用衍生树**：所有账号（网页账号、邮箱账号、第三方 OAuth 衍生账号、子账号）共用同一 `Account` 结构，不设邮箱特殊类型，与邮箱连接器（`connectors/mail`）保持解耦。账号间衍生关系由 `parentAccountId` 与 `authMethod`（`password` | `oauth` | `magic_link`）统一表达。
- **核心字段**：`id`、`label`、`origins[]`、`identifier`、`authMethod`、`parentAccountId`、`owner`（`agent` | `user`）、`scope`（Agent 自建默认 `[creatorBotId]`，对齐每 Bot 独立浏览器 Profile）、`status`（`pending_signup` | `active` | `disabled`）、`createdBy`、`createdAt`、`updatedAt`、`lastUsedAt`，以及 `credentials: { password, passwordHistory, totp, recoveryCodes }`。
- **存储兼容与加密**：在 `secrets.json` 载荷中新增可选字段 `accounts: []` 与 `accountSignupRules: []`，旧版缺省时平滑默认空数组。启用静态加密（`secrets-crypto.js` scrypt + AES-256-GCM 信封）后，API 密钥、账号凭据与注册规则同在一个密文信封中，同一口令解锁，锁定状态拒绝一切写入与读取。
- **密码生成与先落盘状态机**：Host 使用 `crypto.randomInt` 按 `passwordPolicy`（`length`、`symbols`、`requireClasses`）生成随机密码，并在填表之前先以 `pending_signup` 落盘，防止提交后因超时或重启丢失凭据；注册验证通过后经 `confirm` 转正为 `active`。
- **零依赖 RFC 6238 TOTP**：基于 `node:crypto` 的 `createHmac` 实现，支持 `SHA1`/`SHA256`/`SHA512`、6/8 位与自定义周期，并支持 `otpauth://` URI 解析；盲填时若当前窗口剩余不足 2 秒自动顺延取下一窗口码。
- **全量脱敏与不误伤数字**：`password`、全部 `passwordHistory[].password`、`totp.secret`（含 4 字符空格/连字符分组形式）、`recoveryCodes[]` 与已消耗的 `usedRecoveryCodes[]` 全部自动注册进 `secrets.js` 的 `redactor()`；恢复码盲填采用两阶段预留与提交（成功填入后移入 `usedRecoveryCodes[]`，失败则回滚保留）；实时 6 位 TOTP 码不进全局 `redactor()`（避免误伤页面正文数字），而由 Host 实时计算并经盲填通道直接填入。

### 2. 注册审批四态策略（已拍板决策 #1）

当 Bot 调用 `vault_account(action: "prepare")` 准备在站点创建新账号时，Host 按 `(botId, site)` 查询持久化注册策略：

- **同意当次（`allow-once`）**：放行本次 `prepare`，不写长期规则。
- **永久同意（`always-allow`）**：放行本次 `prepare` 并持久化 `(botId, site) -> allow`，后续同站点免打断，可在设置页撤销。
- **拒绝当次（`deny-once`）**：中止本次注册、不生成密码，不写长期规则。
- **永久拒绝（`always-deny`）**：中止本次注册并持久化 `(botId, site) -> deny`，后续该 Bot 再尝试同站点注册时直接硬拒绝、不再弹卡打扰，直至用户在设置页撤销。
- 远程端（`remote === true`）不允许执行 `always-allow` / `always-deny` 永久规则授权，亦不允许明文揭示凭据。

### 3. 零 System Prompt 膨胀与极简工具面（已拍板决策 #3、#4）

- **0 新增 `systemPrompt.section`**：不向系统提示词追加账号保管箱或用户画像长段落。
- **精确新增 2 个顶层多动作工具**：
  - `vault_account({ action: "list" | "prepare" | "confirm" | "update" | "capture_totp" | "capture_recovery", ... })`
  - `user_profile({ action: "get" | "search" | "set" | "delete", ... })`
- **0 新增浏览器工具**：浏览器盲填直接扩展既有 `browser_type`（新增与 `text` 互斥的 `credential: { accountId, field: "username" | "password" | "totp" | "recovery_code" }`）及 `browser_exec` 的 `type`/`fill` 宿主回调；2FA 与恢复码的盲捕获由 `vault_account(capture_totp | capture_recovery)` 直接在 Host 内调用 Browser Worker 完成，明文直入加密存储、永不返回 LLM。
- **浏览器按需 JIT 提示**：仅当当前页面命中可访问的已存账号域名或页面存在密码/2FA 输入框时，在当次 `browser_snapshot` 尾部追加一行紧凑 `[Vault: ...]` 提示（包含 `accountId`、`authMethod` 与 OAuth 父号链）；普通页面 0 token 开销。

### 4. 五层浏览器纵深安全防线

1. **Origin + Frame 强校验**：盲填与捕获前后同时核验顶层页面与目标元素所在 Frame 及其祖先链的 `origin` 均命中 `account.origins`（并对目标元素加临时 nonce 防 TOCTOU），拒绝 `data:`、非 HTTP(S)、沙箱 opaque origin 与跨域钓鱼 `iframe`，校验通过后 Host 才解析单次值；所有裸主机绑定（含 `example.com`、`localhost`、`localhost:3000`）统一仅匹配 `https:`，明文 `http://`（包括本地环回开发服务）必须显式绑定 `http://...`（如 `http://localhost:3000`）；Agent 不得通过 `vault_account(update)` 为既有账号扩展新域名，仅允许用户在设置页扩展。
2. **DOM 语义校验**：`field === "password"` 仅允许原生 `<input type="password">` 或显式 `autocomplete="current-password" | "new-password"` 的 `<input>`，`field === "totp"` 与 `field === "recovery_code"` 同样要求对应一次性码/恢复码语义输入并拒绝普通搜索/邮箱/URL 等非认证字段。
3. **文本 + 视觉双脱敏**：文本经 `redactor()` 与 RFC 3986 编码脱敏；一旦页面发生过密码盲填，`browser_snapshot`（ARIA 快照）与 `browser_screenshot` 均会递归穿透开放 Shadow DOM 对密码输入施加临时值脱敏与 CSS 遮罩/模糊，防止“点显示密码眼睛再截屏或读快照”的侧信道窃取。
4. **Worker 与脚本隔离**：不向 Browser Worker 全量同步保管箱；单次 IPC 瞬时下发、零缓存、零日志；`browser_exec` QuickJS 沙箱无法读取密码框 `.value`。
5. **人类主权与群聊边界**：用户保留所有账号（含 Agent 自建）的最高查看、编辑、停用与删除权；遇 CAPTCHA、短信验证或付款走既有 `browser_handoff`；群聊延续 `secrets.js` 规则禁止在群转录暴露账号凭据元信息。

### 5. 用户画像数据模型、检索与直写可撤销治理（已拍板决策 #2）

- **本机真相源**：`<DSH_HOME>/bot/user-profile/profile.json`（原子写 + 串行写队列 + 写租约）、`journal.jsonl`（记录每次变更前后快照、操作者与原因，支持单条一键撤销）与 `retired.jsonl`（归档过期或合并条目）。
- **分层命名空间**：规范区 `identity.*`、`work.*`、`prefs.*`、`boundaries.*` 与开放区 `interests.<slug>`、`context.<slug>`（建议带 `until`）、`facts.<domain>.<slug>`。每条携带 `{ key, value, kind: "scalar"|"list"|"note", always, tags, confidence, pinned, until, updatedAt, updatedBy, revision }`。
- **双路零依赖检索**：`get` 支持精确 `key`、命名空间 `prefix`、标签 `tags`（全省略时返回顶层命名空间计数目录）；`search` 复用 `memory-entries.js` 的 `searchWordsOf()` + 内存 BM25 检索 `key + value + tags`，不引入向量库或外部服务。
- **直写可撤销与 `pinned` 保护**：除 `pinned: true` 条目（硬拦截所有 Agent 改删）和隐私 Bot 外，公开 Bot 的新增与更新**直接生效并写入 `journal.jsonl`**，不设复杂待确认冲突队列；用户可在设置页随时按条一键撤销。
- **双通道持续更新与隔离门禁**：
  - 显式调用 `user_profile(set|delete)` 实时生效；
  - 后台空闲复盘 `memory-review.js`（仅消费 `trust === 'owner'` 行，零主对话 token）携带规范 Key 字典并顺带输出 `profilePatches`；
  - 定期整理 `memory-tidy.js` 归一化同义 Key 并退场已过 `until` 的条目；
  - **隐私 Bot 单向边界**：隐私 Bot 可读全局用户画像，空闲复盘绝不自动写入；显式 `set`/`delete` 必须走人工审批卡展示待公开键值，批准后才落盘；
  - **反密钥硬门禁**：任何写入落盘前同时校验 `looksSecret()`、`otpauth://` URI 与敏感键名规则，以及 `rt.containsVaultPlaintext()`（保管箱加密锁定期间内存中无明文，自动回退至上述静态启发式检查），命中即硬拒绝。
- **自动召回与 `always` 硬上限**：用户画像 BM25 命中接入既有 `MEMORY_RECALL_SOURCE` 自动召回（未命中 = 0 token）；仅极少数 `always: true` 条目（硬上限 **5 条 / 300 字符**）并入既有段首 `OWN_MEMORY_SOURCE` 快照。

### 6. 设置页与卡片交互落位

全部界面组合 `ds-bot/src/client/ui/index.js` 规范载体实现：

- **设置 → 工具 → 密钥与账号**：保留 API 密钥区与静态加密卡片，新增按 `parentAccountId` 树状折叠的**已保存账号**区（短时密码揭示、实时 30 秒倒计时 2FA 码预览、恢复码与历史密码查看复制、随机密码生成、手动录入与编辑含 `otpauth://`、停用与删除）及**账号注册规则**区（一键撤销）。
- **四态账号注册审批卡**：复用 `DeepView`（位于 `approval-card.js`），展示 Bot、目标站点与衍生信息，提供「同意当次 / 永久同意 / 拒绝当次 / 永久拒绝」四个动作，同步接入对话尾与收件箱。
- **设置 → 用户画像**：按命名空间分组的 KV 浏览器，支持搜索、标签与命名空间筛选、行内新增/编辑/删除、`pinned` 锁定、`always` 开关（展示 5 条 / 300 字额度）、更新来源展示，以及读 `journal.jsonl` 展示前后差异与单条一键撤销的**更改记录**抽屉。

## 不做什么

- 不做邮箱特殊账号类型，不把账号保管箱与 `connectors/mail` 强耦合。
- 不自动破解 CAPTCHA、短信验证或付款流程，一律走 `browser_handoff` 交由用户操作。
- 不引入向量数据库或独立后台检索服务。
- 不修改 DSH 上游引擎，不把整份画像或账号列表常驻塞进 System Prompt。
- 不设用户画像冲突待确认队列；冲突回滚由 `journal.jsonl` 一键撤销与 `pinned` 保护承担。
- 不跨 Bot 自动共享 Agent 自建账号与浏览器 Cookie，仅按显式 `scope` 授权。

## 已知限制

- 与既有 `secrets.json` 威胁模型一致：运行中的 Host 进程内存持有解锁后的凭据，静态加密防磁盘/备份泄露，不防已被入侵的本机同用户进程。
- 当静态加密的保管箱处于锁定状态时，Host 内存中不持有已解密凭据，`containsVaultPlaintext()` 仅做无状态回退，此时用户画像写入仍由静态 `looksSecret()`、`otpauth://` 与敏感键名门禁保护。
- 部分站点采用非标准自定义组件替代原生 `<input type="password">`，无法明确识别密码输入时安全拒绝盲填并交由用户接管。
- 被反爬混淆的非常规 Canvas 二维码若本地解码失败，需回退到页面的手动密钥文本节点捕获或设置页手动录入。
- 用户画像自动召回基于词法 BM25，深层同义词依赖规范命名空间、标签与按需 `user_profile` 查询补足。

## 变更

- 2026-12-26：初版设计定稿与实现落地（Account Vault + User Profile）。
