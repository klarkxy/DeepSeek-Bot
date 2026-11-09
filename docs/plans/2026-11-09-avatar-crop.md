# Bot 自己裁头像：crop_avatar

- 日期：2026-11-09
- 代码：`ds-bot/src/host/avatar-crop.js`（解码、裁切、缩放、编码）、`ds-bot/src/host/avatar.js`（读图）、`ds-bot/src/host/tools.js`（工具）

## 为什么

`create_bot` / `update_bot` 收的头像必须已经是 120 KB 以内的小方图，主机不缩放。用户给的是一张大图（立绘、截图、合影）时，Bot 只能请用户自己去裁。主 Bot 看得见图（`read_image`），应该能自己挑出脸或主体那一块，裁好直接换上。

DSH 不给插件提供裁切：`ctx.attachments.readImageRequest` 只能整体缩小。sharp 在 DSH 安装里，按规则不能依赖。所以裁切在插件里用纯 JavaScript 做：`pngjs`（MIT）和 `jpeg-js`（BSD-3-Clause），都没有下级依赖，也不带原生模块。

## 已定的行为

- 工具 `crop_avatar`，**只给 Main Bot 用**：和 `create_bot` 一样，对所有 Bot 都列出，但非 Main Bot 调用时会被拒绝，并提示它去找 Main Bot，或者把现成的小方图交给 `update_bot`。私密 Bot 的头像，其他 Bot 改不了（与 `update_bot` 走同一个隐私判断）。
- 输入：本地路径或 data URL，PNG 或 JPEG，最大 25 MB、4000 万像素；解码在主机唯一的线程上跑，这个上限把耗时压在一秒左右。WebP 和 GIF 会被拒绝，并提示先转成 PNG 或 JPEG。
- 选区：`left`、`top`、`width`、`height`，都是占**显示出来的图**的比例（0 到 1）。用比例而不是像素，是因为 `read_image` 给 Bot 看的是缩小过的图。JPEG 先按 EXIF 方向转正，坐标和 Bot 看到的一致。四个都不给就取中心正方形；只给一部分会被拒绝。
- 选区不是正方形时，取以它中心为中心、能把它整个装下的正方形，超出图片边缘就往里挪；图片放不下时取图片短边。边长小于 16 像素会被拒绝。
- 输出：最长 256×256，小图不放大。按 alpha 加权做面积平均，透明边缘不会发黑。有透明就存 PNG，PNG 超过上限或者没有透明就存 JPEG（质量从 90 往下降，直到放得进 120 KB）。结果再走一遍 `readAvatar` 的校验。
- `apply: false` 只把裁好的图写到系统临时目录的 `ds-bot-avatar-previews/` 下，返回路径，让 Bot 先用 `read_image` 看一眼；不写进 Bot 的工作文件夹，也不改头像。默认直接换上，保留 Bot 原来的角色形状（`avatar.shape`），只替换照片。
