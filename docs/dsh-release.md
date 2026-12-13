# DSH 插件发行与安装

推荐安装方式是在 DSH **插件 → 添加插件** 输入 `https://github.com/ddd104/dsh-bridge-unreal`。仓库根目录提交了可直接运行的 bundle，不依赖安装脚本构建。

## 维护 GitHub 安装源

```powershell
npm ci
npm run check
```

提交源码、`package.json`、锁文件和重新构建的 `lib/*.js`，推送到默认分支。安装器只看远端文件，未推送的本地改动不会出现在 GitHub 安装中。升级时同步增加 `package.json` 和锁文件版本，再构建；保持包名 `dsh-unreal-bridge`。

## 单独交付安装包

```powershell
npm run package:dsh
```

根目录的 `dist/` 仅存放本地生成的 DSH 和 UE 发行文件，Git 会忽略整个目录。执行上述命令后，`dist/dsh/` 会生成以下五个文件。

- `dsh-unreal-bridge-0.6.10.tgz`
- `install-dsh.bat`
- `install-dsh-release.ps1`
- `resolve-dsh-cli.ps1`
- `INSTALL.txt`

将五个文件放在同一目录，双击 `install-dsh.bat`。脚本调用 DSH 官方安装命令，默认使用已初始化的 `desktop` 配置，先备份配置并按 SHA256 保存安装包。安装后完整退出 DSH（包括托盘）再打开。安装机器不需要本仓库源码或系统 Node.js，依赖下载需要联网。

也可将 `.tgz` 的绝对路径粘贴到 DSH 添加插件输入框，或使用 DSH CLI：

```powershell
dsh plugin --profile desktop add 'github:ddd104/dsh-bridge-unreal' --ignore-scripts
```

发行包包含五个 JS 文件：宿主、客户端、Remote、Knowledge Worker 和 Embedding Worker。两个 Worker 必须与宿主配套，知识文档解析器及 PDF 资源已打入 Knowledge Worker，无需从用户工程加载可执行模块。

开发与宿主知识索引要求 Node.js `^22.23.5 || >=24.15.0`（含 SQLite FTS5）。发行包不含开发源码、测试、sourcemap 或 UE 插件。JS 构建产物仍可阅读，不是源码加密；第三方依赖保留各自许可证。许可文件随包交付。

## 从源码安装和卸载两端

先运行一次 DSH Desktop 初始化配置，完全退出 DSH 并关闭目标工程。从仓库根目录运行 `install-dsh.bat` 会执行 `npm ci` 和 `npm run package:dsh`，再安装到 `desktop` 配置。传入一个 `.uproject` 路径即可同时从本仓库安装 UE 插件。单独交付的 `dist/dsh/install-dsh.bat` 只安装 DSH 端。

如果已经生成 DSH 安装包，可直接运行以下 PowerShell 命令。可用 `-Profile` 选择其他已初始化的配置，用 `-DshCli` 或环境变量 `DSH_CLI` 指定 DSH 安装目录或 `dsh.cmd`。安装时还可用 `-Archive` 指定 `.tgz`，默认读取 `dist/dsh/` 中与当前版本匹配的包。

```powershell
$project = 'D:\UnrealProjects\MyGame\MyGame.uproject'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Project $project
```

安装程序先校验 UE 工程与本地插件，再备份 DSH 配置并调用官方 CLI。UE 端使用与源码 ZIP 相同的文件清单，升级时保留已有的 `Config/Knowledge/ProjectMemory.project.json` 和 `Cache/`。旧版插件整体移入工程的 `Saved/DSHUnrealBridgeBackups/`。如工程仍有 `AgentProjectGraph`，脚本会将它一并归档。没有新缓存身份时会迁入尚缺的 `UE`、`Evidence`、`Experiences` 缓存目录。完成后用 UE 5.8 编译项目的 Editor 目标，启用插件，重新构建图谱和记忆。

仓库已包含固定运行时和已构建的知识工具。修改知识工具源码后，先执行 `scripts/prepare-knowledge.ps1` 更新产物，再打包安装。

卸载时关闭两端，指定与安装时相同的工程和配置。以下命令从所选 DSH 配置移除插件，将指定工程的 UE 插件移入备份目录，保留资产和项目资料。共用该 DSH 配置的其他项目也将失去 DSH 端入口。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1 -Project $project
```

## 单独打包与发布 UE 插件

准备好 `unreal/DSHUnrealBridge` 的固定 Node 运行时与知识工具后，运行 `npm run package:ue`。命令验证配套运行时和 Worker 依赖，在 `dist/ue/` 输出 Windows x64 源码 ZIP、SHA256 校验文件和 `ue-release.json`。ZIP 包含源码、配置、技能、许可证、固定 Node 和已构建的知识工具。UE DLL 由目标工程编译。

宿主下载清单 `src/ue-release.json` 固定到[本仓库的 UE 0.5.5 源码 ZIP](https://github.com/ddd104/dsh-bridge-unreal/releases/download/ue-v0.5.5/DSHUnrealBridge-0.5.5-Win64-source.zip)。公开下载不需要 GitHub 凭据。安装器校验压缩包大小、SHA256、解压体积、文件数量和插件版本，校验通过后才替换项目中的插件。重新打包时，下载地址取自 `package.json` 的 `repository.url`。

独立发布时，先将对应的源码提交推送到本仓库，再运行 `npm run publish:ue`。脚本使用 `GITHUB_TOKEN` 或 Git Credential Manager 中的 GitHub 凭据，校验 `dist/ue/` 中的产物，在本仓库创建或更新 `ue-v<版本>` Release。同名资产仅在大小与 SHA256 一致时复用。重新发行内容有变动的同仓库资产前，应增加 UE 插件版本。

升级时将新生成的完整清单与对应的插件版本一起提交，重新构建 DSH 插件。发布后再验证匿名下载和安装。只改 URL 会造成大小或 SHA256 校验失败。

```powershell
Copy-Item -LiteralPath dist/ue/ue-release.json -Destination src/ue-release.json
npm run check
npm run package:dsh
```

旧的引擎专用预编译方式仍可通过 `scripts/package-ue-release.ps1 -PackagedPlugin '<UAT输出>' -EngineLabel UE5.8.4-Win64 -IncludeBinaries` 使用。
