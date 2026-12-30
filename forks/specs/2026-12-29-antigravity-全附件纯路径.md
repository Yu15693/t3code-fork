# Antigravity 全附件纯路径

## 背景

在默认实现中，`buildAntigravityPrompt` 会将小于上限的图片（≤ 10 MiB）、音频（与图片合计 ≤ 30 MiB）、文本文件（≤ 1 MiB）以及 PDF（≤ 50 MiB）直接内联为 base64 内容块或 `resource_link` 发送给 `agy acp`。

实际长程会话中存在两个问题：

1. **单轮负载过重**：一次附带多张高分辨率照片或数份合计接近 30 MiB 的 PDF 时，单轮请求容易超时或明显卡顿；对于仅需归档、重命名或脚本处理的文件，强制内联也会白白消耗多模态输入预算。
2. **压缩后仍永久残留**：`agy` 会将用户消息内联的媒体写入会话目录的 `.user_uploaded/` 并在 `/compact` 后继续附带，而普通 `read_file` 工具调用的结果会在压缩时被摘要替换。长会话中反复发图后，即使执行 `/compact` 也会越用越慢。

## 目标

- 发往 Antigravity（`agy acp`）的用户消息不再内联任何附件内容（图片、音频、PDF、文本均不内联或挂载 `resource_link`）。
- 保留附件落盘路径校验（路径无效或文件缺失时仍报错），由消息文本中已附带的 `[Attached image/file "..." is saved at: <path>]` 将本机路径交给模型，由模型通过内置 `read_file` 按需选择分辨率、页码或跳过读取。
- 不影响 Codex、Claude 等其他 Provider，也不改变前端/移动端上传与界面缩略图展示逻辑。

## 方案

- 精简 [AntigravityAcpSupport.ts](../../apps/server/src/provider/acp/AntigravityAcpSupport.ts) 中的 `buildAntigravityPrompt`：
  - 仅保留文本块组装与每个附件的 `resolveAttachmentPath` / `fileSystem.stat` 存在性校验；
  - 移除针对图片、音频、PDF 与文本文件的内联读取与内容块构造逻辑，以及不再使用的 MIME/体积常量。
- 更新 [AntigravityAcpSupport.test.ts](../../apps/server/src/provider/acp/AntigravityAcpSupport.test.ts) 中 `buildAntigravityPrompt` 的单元测试，覆盖全附件纯路径不触发文件流读取、超 30 MiB 大图批次不再失败、空输入报错与缺失文件报错。

## 取舍

- **代价**：模型需要查看图片或阅读 PDF/音频时，会多一次 `read_file` 工具调用（通常增加约 1 秒延迟）。
- **收益**：彻底避免大附件卡死首轮请求与 `/compact` 后残留 `.user_uploaded/` 拖慢长程会话；模型可按需控制 `MediaResolution`、PDF 页码或跳过读取。

## 相关已知限制

- Web 端「缩放图片附件」开关（`t3code.resizeImageAttachments`）目前在 [useResizeImageAttachments.ts](../../apps/web/src/hooks/useResizeImageAttachments.ts) 中直接读写浏览器 `localStorage`，未纳入 `client-settings.json`（[settings.ts](../../packages/contracts/src/settings.ts) 的 `ClientSettingsSchema`）。
- 配合本补丁保留原图落盘时，需在各客户端界面手动关闭该开关，暂时无法通过 `client-settings.json` 统一同步或备份；后续如有需要，可在 `ClientSettingsSchema` 中新增对应布尔字段并将该 hook 迁移至 `ClientSettings`（保留一次性 `localStorage` 回退迁移）。

## 移除条件

当上游 T3 Code 原生提供 Antigravity 附件纯路径开关（或按需读取模式），且 `agy` 支持在 `/compact` 时清理历史用户上传媒体时，可评估移除本补丁。
