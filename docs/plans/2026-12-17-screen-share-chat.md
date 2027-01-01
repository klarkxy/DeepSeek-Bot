# 持续共享屏幕

## 为什么

用户在和一个 Bot 或群聊协作时，常常需要让 Bot 看到自己眼前的画面：一份正在改的界面、一个报错窗口、一页文档。现在只能手动截图再上传。持续共享屏幕让用户选好一个屏幕或窗口后，每次发送消息时自动截取一帧当前画面，作为普通图片附件随消息发出。

## 范围

| 运行环境 | 结论 |
|---|---|
| DS Bot Desktop | 完整支持：Electron 选源桥接 + 标准 Dialog |
| 自有 `app/ui` 运行于普通浏览器 | 通过原生 `getDisplayMedia` 选源，要求安全上下文及浏览器支持 |
| DSH Web / DSH Desktop 插件态 | 本期隐藏入口，保留后续适配空间 |
| Classic Agent、子代理、只读会话 | 本期不开放 |

共享流归 DS Bot 自有前端（`app/ui`）持有。不新增 Host 聊天协议，不改 DSH，也不影响电脑操控功能。

## 已定的行为

### 生命周期

- App 创建一个窗口级 controller（`app/ui/src/screen-share-controller.js`），通过可选 props 注入 `HeaderPill` 和 `Composer`；插件态拿不到这些 props，所以入口不出现。
- 状态：`idle → picking → live ⇄ paused → idle`。共享按稳定的 Bot/群聊 ID 绑定，并记录开始时的 Session ID。
- 切换聊天、进入 Classic / 子代理、会话被覆盖或失效、页面卸载都会停止共享。`track.ended` 同样会停止并清空。
- 暂停会禁用视频轨道并停止预览与附件注入；恢复重新启用。切换来源成功后替换流并释放旧流，取消选源保留原状态。迟到的异步选源结果直接释放。
- 流、隐藏的静音 `<video>` 与请求代次只保存在内存里。停止时对所有轨道 `stop()` 并清空 `srcObject`。

### 选源

- Electron 主进程的 `setDisplayMediaRequestHandler` 校验主窗口、主 frame、可信 origin、用户手势和纯视频请求，再用 `desktopCapturer` 枚举来源。它只接受本次列表中由 `window.dsBotApp.screenShare.choose` 选中的 source；取消、超时、导航、窗口销毁与重复请求安全收尾且只结算一次。
- 前端用标准 `Dialog` + `Segmented` 列出屏幕与窗口缩略图，首次说明共享对象和「每次发送消息时附带当前画面」；群聊说明截图会作为群消息附件处理。macOS 权限被拒时给出系统设置指引。
- 普通浏览器回退到原生 `getDisplayMedia({ video: true, audio: false })`。

### 发送截帧

唯一注入点在 `app/ui/src/composer-area.js` 的 `submit()`：所有 slash 命令处理完之后、`draftFilesOf(items)` 与 requestId 计算之前。Enter、发送按钮、排队与 steer 都走这一个入口。

- 隐藏的静音 `<video>` 持有流，提交瞬间只绘一次 Canvas。最长边 1920px，JPEG 初始质量 0.82；超限时对同一帧降质或缩放。
- 用 `attachmentLimitsOf` 的限额检查 JPEG 类型、单图大小、图片数量、图片总量及包含 Base64 开销的批次预算。
- 生成普通 `File` 追加到本次提交的 `items`，走现有 `stageAttachmentItems → actions.send`，不预上传、不新增 RPC。
- 截帧期间加提交锁；异步返回后复核聊天、Session、流代次和输入框编辑版本，发生变化则取消这次提交，保留新的待发输入。
- 画面未就绪、编码失败或预算不足：阻止发送并在 Composer 行内提示「暂停共享后可发送原消息」。
- 模型明确声明不支持图片时给出提示；群聊不因单个纯文本成员拒绝整个群聊（沿用现有模型选择与图片阅读回退）。

### 防重复

用内存 `WeakSet<File>` 标记自动生成的截图（不看文件名，不写入待发输入存储）：

| 场景 | 行为 |
|---|---|
| 新普通消息 | 截一帧 |
| slash 命令、空输入、继续失败生成 | 不截帧 |
| 已排队消息实际发送或插队 | 复用已提交附件 |
| `bot/stale` 自动重传 | 复用原 File |
| FailedSendBar 直接重试 | 复用原 items 和请求身份 |
| 失败自动恢复、手动恢复后再次提交 | 识别原共享截图，不重复追加 |

### UI 载体与性能

- 入口在 `.dsb-composer-tools`（复用 `MonitorIcon`），并通过可选回调给 `ComposerPlus` 增加「Share screen」菜单项。
- 状态接入 `HeaderPill.extraPods` 的 `screen-share` Pod（`IslandPod` / `IslandPanel`），纳入 `activeExtraPod`、`extraOpen` 与互斥展开逻辑；展开后直接绑定同一 MediaStream 做实时预览，提供切换、暂停/恢复、停止。收起后卸载预览，不用定时截图。
- 选源、预览、截帧和 controller 均按需加载，首屏只保留入口与轻量状态接线。

## 隐私决定

- 不发送消息时不截帧、不编码、不上传；共享的流只在内存，不写磁盘、不写入待发输入存储。
- 不把持续画面通过 IPC 传输；主进程只传来源列表（缩略图与临时标识）。
- 截图只作为这一条消息的普通图片附件，和用户主动添加的图片走同一条发送与存储路径；用户可随时暂停或停止共享。

## 已知限制

- DSH 插件态本期不提供入口：rc.5 的 `InputActions` 没有公开的异步提交前附件注入接口，不拦截 DOM、不替换发送按钮、不 patch DSH。
- Linux Wayland/PipeWire 由系统门户先行选源，可能只返回一个来源，不承诺枚举完整窗口列表。
