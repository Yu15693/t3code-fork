# Fork 维护

这里维护 [Yu15693/t3code-fork](https://github.com/Yu15693/t3code-fork) 的自用约定：在官方稳定版上叠加少量补丁，自行构建 macOS 与 Windows 桌面版，并手动选择升级时机。当前不使用 T3 Connect。开发环境和工程规则沿用 [AGENTS.md](../AGENTS.md)；处理具体补丁时，再阅读[补丁索引](#补丁索引)中对应的 Spec。

本页只记录长期约定，不记录当前版本。当前维护的补丁分支是版本最高的 `patches/v*`，日常使用的构建是最新的 `yu/v*` 标签，标签说明中记录该构建的验证结果：

```bash
git branch -a --list '*patches/v*'
git tag --list 'yu/v*' --sort=-version:refname -n20
```

本仓库公开。本页、Spec、源码注释、测试样例（fixture）与提交说明只写通用约定与功能行为本身，不提及本机的私有仓库、个人 Agent 配置及其中的具体名称，不夹带本机绝对路径、个人账号或私人使用场景细节；提交前检查 `git diff` 确认无敏感或私有信息残留。

## 仓库与命名

| 对象                    | 用途                                                                 |
| ----------------------- | -------------------------------------------------------------------- |
| `upstream`              | 官方仓库：`https://github.com/pingdotgg/t3code.git`                  |
| `origin`                | 自己的 Fork：`https://github.com/Yu15693/t3code-fork.git`            |
| `main`                  | 仅从 `upstream/main` 快进同步，作为干净的上游参考                    |
| `patches/v<上游版本>`   | 以该官方稳定 tag 为起点的补丁栈，例如 `patches/v0.1.9`               |
| `yu/v<上游版本>-<序号>` | 带说明的标签，固定实际构建并安装的提交；序号区分同一基线下的多次构建 |
| `backup/…`              | 整理分支前的本地备份，不推送                                         |

上游 tag 按需获取，例如 `git fetch --no-tags upstream tag v0.1.9`，保持原名和指向。不使用 `git push --tags` 批量推送，自用标签单独推送；已推送的标签不移动。启用 Fork 的 Actions 前检查继承的 [release workflow](../.github/workflows/release.yml)，其中的定时任务和 `v*.*.*` 触发器需要单独适配。

## 补丁栈

每条补丁分支从官方 tag 开始，之后只有自用提交，`git log v<上游版本>..patches/v<上游版本>` 即为全部自用改动：

1. 第一个提交是维护配置：本页、[AGENTS.md](../AGENTS.md) 中的读取入口和 `mise.toml`。
2. 之后每个提交承接一个具体行为，连同它的 Spec、补丁索引条目、必要测试和提示词预算快照一起提交。

提交说明使用 Conventional Commits，记录实际行为、依赖和验证。从旧补丁分支迁移来的提交保留来源（`cherry-pick -x` 生成的记录，或手动整理时的 `Reorganized-from:`），适配新基线时有取舍的，简述冲突和处理方式；全新补丁没有来源记录。

日常维护只追加提交，补丁分支不改写历史，也不需要强推：

- 新的行为：新增一个独立提交。
- 修改已有补丁：用 `git commit --fixup=<原补丁提交>` 追加提交，标题自动成为 `fixup! <原提交标题>`。下次升级时再合入原提交，见[升级](#升级)。
- 新增补丁前，先核对已有配置和上游 issue/PR 是否已经提供相同能力。

## Spec

Spec 放在 `specs/YYYY-MM-DD-简洁中文主题.md`，日期为首次创建日期。每份记录一个行为补丁的背景、目标、方案、取舍和移除条件，随该补丁一起迁移。目标或方案发生实质变化时更新原文件；变化大到相当于新补丁时新建 Spec，并在旧文件中关联。

Spec 不记录某次构建的验证状态。源码检查写进提交说明，安装包验证写进对应 `yu/v*` 标签的说明。运行日志和二进制留在本地或发布产物中。

### 补丁索引

| 补丁                                                                             | 说明                                                                                           |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [自用构建禁用更新](specs/2026-11-09-自用构建禁用更新.md)                         | 自建桌面包不携带更新源，保持手动升级                                                           |
| [子代理复用](specs/2026-11-19-子代理复用.md)                                     | 派发前查看已有子代理，由 Agent 每轮判断是延续原子线程还是新开委派                              |
| [关闭浏览器访问时不注入提示词](specs/2026-11-22-关闭浏览器访问时不注入提示词.md) | 关闭 `enableAgentBrowserAccess` 后，各 Provider 均不注入 `preview_*` 提示词                    |
| [Markdown 导出分享长图](specs/2026-11-29-markdown-导出分享长图.md)               | 新增原生 `markdown_to_image` MCP 工具，复用 `<ChatMarkdown />` 与无头 Chrome 导出高清 PNG 长图 |
| [本地网关允许探测 Codex 额度](specs/2027-01-01-本地网关允许探测Codex额度.md)     | 当 Codex 通过本机 loopback 网关转发自有 OpenAI 登录时，仍允许探测并展示原生账号额度            |
| [Antigravity 全附件纯路径](specs/2026-12-29-antigravity-全附件纯路径.md)         | Antigravity 提示词不再内联图片/音频/PDF/文本附件，统一传落盘路径由 `read_file` 按需读取        |

## 升级

每隔几周查看官方稳定版的发布说明，按需要决定是否升级；重要安全修复可以提前处理。补丁分支不跟随 `main` 或 Nightly。下文 `<旧>`、`<新>` 替换为实际的上游版本，例如 `v0.1.9`。

1. **准备**：确认工作区和暂存区干净，获取新 tag。需要更新参考分支时，仅快进合并 `upstream/main`；快进失败先核对差异，不强制重置。
2. **筛选补丁**：对 `<旧>..patches/<旧>` 中的每个行为补丁，查看新 tag 的实际代码和相关 issue/PR，判断上游是否已提供相同行为。已覆盖的补丁不再迁移，在新分支第一个提交的说明中写明 `Dropped: <原提交> <依据>`。除了功能和代码变化，也检查新版本给 Agent 的提示词、工具和参数是否与本机的 Agent 配置冲突；有冲突时调整本机配置，或新增补丁。
3. **迁移**：从新 tag 创建分支，按原顺序迁移提交，再把 `fixup!` 提交合入各自的原提交：

   ```bash
   git switch -c patches/<新> <新>
   git cherry-pick -x <要迁移的提交…>
   git rebase -i --autosquash <新>
   ```

   第二条命令可以直接传入范围 `<旧>..patches/<旧>`；有补丁不再迁移时，改为逐个列出要迁移的提交。遇到冲突时在当前补丁内解决，完成该提交前在提交说明中补充适配说明，不另建“解决冲突”提交。`rebase -i --autosquash` 会把每个 `fixup!` 排到对应原提交之后并标记合并，保存后历史中每个行为只剩一个提交。

4. **维护配置**：核对 `mise.toml` 与新版 [package.json](../package.json) 中的 Node、pnpm 版本及 `vite-plus` catalog 版本一致；本页和 Spec 中引用的文件和章节仍然存在。
5. **审查与验证**：用 `git range-diff <旧>..patches/<旧> <新>..patches/<新>` 核对每个补丁的保留、移除和适配，再按[构建与验证](#构建与验证)执行源码检查。
6. **发布分支**：验证通过后推送新的补丁分支。旧补丁分支保持不变，供追溯和回退；安装新版本按下一节单独进行。

升级验证未通过时，保留新分支现场继续修复，继续使用旧版本。

## 构建与验证

- **环境**：工具链由 `mise.toml` 固定，依赖按[开发指南](../docs/operations/00_development.md#first-checkout)准备，版本以 [package.json](../package.json) 和锁文件为准。
- **源码检查**：功能改动按 [AGENTS.md 的验证要求](../AGENTS.md#verifying)执行，推送前运行 `vp run check:changed <新>`，即以当前分支的上游 tag 为基准。修改运行时提示词时，还需按 [evals 指南](../evals/README.md)验证模型行为。只改文档时只检查入口、链接和命令来源。
- **构建**：
  - macOS 桌面包入口为 `T3CODE_DESKTOP_VERSION=<版本> vp run dist:desktop:dmg`（或直接执行 `node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --build-version <版本>`）。上游在打 `v<版本>` tag 时 `package.json` 仍保留上一个版本号，且 `resolveTaggedSourceVersion` 仅在 `HEAD` 直接指向 `vX.Y.Z` tag 时自动识别；在 `patches/v*` 分支上直接运行不带版本号的命令会回落到旧版本号（例如 `0.1.9`）。**若基于上游 Nightly tag 构建且希望沿用 `T3 Code (Beta).app` 身份、正式版图标与现有资料目录，传给 `T3CODE_DESKTOP_VERSION` 的版本串不得匹配 `/-nightly\.\d{8}\.\d+$/`**（`resolveDesktopUpdateChannel` 会将其切为 `T3 Code (Nightly)` 并隔离资料目录），应使用如 `0.1.12-yu.20261125` 的版本串。系统依赖、默认不做发行签名的行为及产物位置见 [Desktop artifacts](../docs/operations/00_development.md#desktop-artifacts)。
  - Windows 桌面包（x64 NSIS）入口为直接执行 `node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --build-version <版本>`（pnpm 12 下若通过 `pnpm run dist:desktop:win:x64 -- --build-version` 传参会把 `--` 透传给脚本导致参数解析报错）。Windows 构建需注意三点：
    1. **前置依赖**：除 Rust（`x86_64-pc-windows-msvc`）与 Python 3 外，Visual Studio Build Tools 2022 必须勾选 **MSVC Spectre x64 库**（`Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre`），否则预检会失败。
    2. **本地无签名文件数校验**：本地无签名打包产物的松散文件数可能超过上游 CI 默认上限 `WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 90`；本地自建时可临时调高该常量（打包完成后 `git checkout -- scripts/build-desktop-artifact.ts` 恢复）。
    3. **仅改动 `apps/server/` 时的快速路径**：Windows 11 下 `electron-builder` 在修改 `.exe` 资源时偶发 `EBUSY` 锁文件；若本次更新仅涉及 `apps/server/`（桌面壳与前端未变），可使用 `--keep-stage` 从暂存目录提取新打包的 `server.asar`，直接用下方 `install-windows.ps1 -ServerAsar` 热替换。
  - 仅构建 Linux 无桌面服务端归档（CLI archive）时，不涉及 `apps/mobile`；安装依赖应通过 `vp install --frozen-lockfile --filter t3...` 过滤掉移动端 workspace，避免移动端包的 `postinstall`（如 `react-native-enriched-markdown`）在每次干净构建时现场下载无关的 iOS 资产。随后按需执行版本写入、resource monitor 编译、`vp run --filter t3 build`、`apps/server/scripts/cli.ts build-exe`、`scripts/build-cli-archive.ts`，并用 `scripts/smoke-cli-archive.ts --archive <归档> --expect-version <版本>` 校验。归档包含一层 `t3-<版本>-<平台>-<架构>/` 顶层目录，解压到运行时缓存目录时需配合 `--strip-components=1`。
- **安装包验证**：实际启动安装包，确认后台服务来自该安装包，并检查各 Spec 的目标行为；开发进程通过不能代替安装包验证。首次验证使用独立目录和测试数据，真实数据副本按 [Dev servers and test data](../AGENTS.md#dev-servers-and-test-data) 准备。`T3CODE_HOME` 只控制服务状态，不能隔离 [Electron 资料目录](../apps/desktop/src/app/DesktopUserData.ts)；并行试用时还需核对应用身份和实际连接的服务。
- **打标签**：准备安装的构建通过验证后，在其提交上创建 `yu/v<上游版本>-<序号>` 带说明的标签，说明中记录应用版本、构建环境与命令、产物校验值和验证结果，然后单独推送该标签。

## 安装与回退

- **替换日常版本前**：确认活动任务可以中断，停止相关应用与服务，备份完整的 T3 home 和实际 Electron 资料目录，保留旧安装包。凭据和会话备份仅保存在本地；运行中只复制 SQLite 主文件不能充当完整备份。
- **macOS 半自动换包与重启验证**：需要由 Agent 协助完成本地安装时，严格按以下顺序执行，不跳过确认：
  1. **先构建并预检汇报**：完成 `dist:desktop:dmg` 构建并运行 `--dry-run` 预检后，先向用户汇报新版本号、DMG 路径与 SHA256、目标 `.app` 及将要备份的目录，**取得用户明确同意**后再进入换包。
  2. **默认预约重启后验收定时任务**：用户同意换包后，在调用 `--detach` **之前**，默认通过 T3 Code 的持久化定时任务（`schedule_task`，配合 `bindToCurrentThread: true`）预约约 2 分钟后的一次性验收任务；重启后任务自动触发，读取本次 `install.log`、核对 `Info.plist` 版本号与主/后端进程，并删除该一次性任务（若换包失败回滚，也应及时删除）。仅在用户明确表示无需自动验收时跳过。
  3. **脱离进程树执行换包**：Agent 进程运行在 T3 Code 服务端进程树下，不可在同步 shell 中直接关停应用；使用 [install-macos-dmg.sh](./scripts/install-macos-dmg.sh) 的 `--detach` 模式交给 `launchd` 独立执行（默认延迟 `20s` 让当前回复完整落盘）：

     ```bash
     ./forks/scripts/install-macos-dmg.sh --dmg <DMG路径> --dry-run
     ./forks/scripts/install-macos-dmg.sh --dmg <DMG路径> --detach
     ```

     脚本会短暂延迟让当前轮次结束，向旧应用主进程发 `SIGTERM` 优雅关闭并等待子进程完全退出，使用 APFS 克隆备份（`cp -cR`，跨卷回退 `cp -a`）将旧 `.app` 以及 `$T3CODE_HOME/userdata/` 下的核心状态库（`statev2.sqlite*`、`server-owner.sqlite*`）与轻量配置（`settings.json`、`keybindings.json`、`secrets/`、`clerk/`、`themes/` 等，不含 `worktrees`、`providers` 会话目录、`logs`、`attachments` 与 Electron 缓存）备份至 `$HOME/.t3-backups/<时间戳>/`（升级成功后默认最多保留最新 3 份，可通过 `--keep-backups` 调整），挂载 DMG 替换目标 `.app`（任一步失败自动回滚旧 `.app`），最后重新拉起新版应用并核对版本、主进程与内置后端进程，全程日志写入备份目录。
- **Windows 半自动换包与重启验证**：与 macOS 流程并列，使用 [install-windows.ps1](./scripts/install-windows.ps1) 完成安全替换：
  1. **先构建并预检汇报**：完成 NSIS 安装包构建（或 `--keep-stage` 产出新 `server.asar`）并运行 `-DryRun` 预检，向用户汇报模式、产物路径与 SHA256、目标安装目录与备份目录，**取得明确同意**后再执行替换。
  2. **按改动范围选择替换模式**：
     - 全量升级（桌面壳、前端或原生依赖有变化）：使用 `-Installer` 走 NSIS `/S` 静默安装；
     - 纯服务端补丁（仅 `apps/server/` 有变化）：使用 `-ServerAsar` 直接热替换 `resources\server.asar`（失败自动回滚旧 `server.asar`）。
  3. **脱离进程树与交互会话拉起**：在 T3 Code 内部会话触发本机换包时，同样先用 `schedule_task` 预约重启后验收任务，再使用 `-Detach` 交由 Windows 交互式计划任务（`schtasks /IT`）异步执行；远程 SSH（Session 0）执行时，脚本也会通过交互式计划任务将新版应用拉起到桌面会话（注意：若 OpenSSH 默认 Shell 为 Git Bash，执行前确保 `C:\Windows\System32` 优先于 Git `usr\bin` 以避免 GNU `tar` 冲突）：

     ```powershell
     # 完整 NSIS 安装包替换
     powershell -NoProfile -ExecutionPolicy Bypass -File .\forks\scripts\install-windows.ps1 -Installer .\release\T3-Code-<版本>-x64.exe -DryRun
     powershell -NoProfile -ExecutionPolicy Bypass -File .\forks\scripts\install-windows.ps1 -Installer .\release\T3-Code-<版本>-x64.exe -Detach

     # 仅服务端改动时的快速热替换
     powershell -NoProfile -ExecutionPolicy Bypass -File .\forks\scripts\install-windows.ps1 -ServerAsar <新server.asar路径> -DryRun
     powershell -NoProfile -ExecutionPolicy Bypass -File .\forks\scripts\install-windows.ps1 -ServerAsar <新server.asar路径> -Detach
     ```

     脚本会备份 `$T3CODE_HOME\userdata\` 核心状态库与配置以及旧 `server.asar` 至 `$HOME\.t3-backups\<时间戳>\`（默认保留最新 3 份），优雅退出旧进程，完成替换后自动在交互桌面拉起新版并校验进程与 `server-runtime.json`，日志写入 `install.log`。
- **回退**：数据迁移未必可逆。恢复时使用与旧标签对应的安装包和升级前的备份，备份之后产生的新记录会丢失。
- **切回官方版**：上游已满足全部需要时，用数据副本验证兼容后切回官方应用和服务，详见 [Updating T3 Code](../docs/user/updating.md)。
