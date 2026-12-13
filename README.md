# DSH Unreal Bridge

DeepSeek Harness（DSH）的 Unreal Editor 桥接插件。每个对话可以独立绑定本机 UE 编辑器，显示手动添加的候选资产和独立的 Actor、组件实时选区，并使用蓝图、材质、DataTable、MCP、项目知识、运行快照和图像分析工具。

本仓库提供 **DSH 0.6.10** 插件安装入口，适配 DSH **0.2.1-rc.2**。UE 工程侧使用 [DSHUnrealBridge 0.5.5 插件](https://github.com/ddd104/dsh-bridge-unreal/releases/tag/ue-v0.5.5)，导入项目后需编译并启用。

本文中的 `./` 表示本仓库根目录，命令默认在该目录执行。UE 工程内的路径以 `.uproject` 所在目录为基准；插件内部路径会单独说明。

**仅支持 Unreal Engine 5.8（UE 5.8.x），不支持其他 UE 版本。** 请使用 UE 5.8 创建或打开目标项目，并使用同一引擎版本编译插件。

## 使用流程一览

**安装 DSH 端 → 将 DSHUnrealBridge 导入 UE 5.8 项目 → 编译并启用插件 → 打开两端并绑定对话 → 添加候选资产或选择实时对象 → 提出任务 → 检查结果并保存。**

已经安装 UE 端插件的用户，只需安装本仓库的 DSH 端，然后重新选择编辑器。

| 准备项 | 要求 |
| --- | --- |
| DSH | 已安装并启动过的 DSH Desktop，当前适配版本为 0.2.1-rc.2 |
| 系统与工程 | 当前使用流程面向 Windows、本机 UE 工程；DSH 与 UE 使用同一 Windows 用户运行 |
| UE 插件 | 将 `DSHUnrealBridge` 整个目录导入工程的 `Plugins/DSHUnrealBridge`，编译并启用 |
| 引擎版本 | **仅支持 UE 5.8（5.8.x），其他版本不受支持** |
| 网络 | DSH 安装插件时需要下载依赖；GitHub 安装还需要能够访问仓库或 DSH 提供的镜像 |

仅安装 DSH 端不需要系统 Node.js。开发本插件或从源码准备 UE 端知识工具时，需要 Node.js 22.23.5+（22.x）或 24.15.0+ 和 npm；知识索引要求运行时支持 SQLite FTS5。UE 插件携带固定版本的 Node 24.15.0。

## 第一步：在 DSH 页面安装

### 从 GitHub 安装

GitHub 的默认分支归档只包含预编译的 DSH 插件和说明文件，压缩后约 3 MB。首次安装还需下载缺少的 npm 依赖。UE 插件和它自带的 Node 运行时在第二步单独安装。

打开 **插件 → 添加插件**，在“包名、GitHub 仓库地址或本地目录路径”输入框中粘贴：

```text
https://github.com/ddd104/dsh-bridge-unreal
```

点击 **安装**，完成后启用插件；若输入框上方没有出现 Unreal Editor 面板，完整退出 DSH（包括托盘）后重新打开。

同一输入框也支持明确的 GitHub 包地址：

```text
github:ddd104/dsh-bridge-unreal
```

### GitHub 安装慢时，改用本地目录

1. 用浏览器[下载 DSH 插件 ZIP](https://codeload.github.com/ddd104/dsh-bridge-unreal/zip/refs/heads/main)，解压到固定目录。已有完整仓库的用户可直接使用仓库根目录。
2. 若 DSH 还有正在运行的安装任务，先取消并等待任务结束。
3. 在 **插件 → 添加插件** 中粘贴包含 `package.json`、`cordis.patch.yml` 和 `lib` 的文件夹绝对路径，点击安装并启用。无需执行脚本或编译。

也可以直接在安装框中填写本地 `.tgz` 文件的绝对路径。开发者可在完整仓库运行 `npm run package:dsh` 生成 `./dist/dsh/dsh-unreal-bridge-0.6.10.tgz`。

如果 pnpm 检查 GitHub 连接时超时，或回退到完整 Git 克隆，归档体积缩小也无法加快这一步。可按 DSH 的连接提示选择镜像，或使用上面的本地安装方式。

仓库名是 `dsh-bridge-unreal`，**插件包名和运行时标识仍为 `dsh-unreal-bridge`**，以便沿用旧版设置及通信标识。这不是 npm 包名变更，也不要求同时启用两份插件。若旧版本来自本地安装包，按 DSH 界面提示先卸载旧包，再安装本仓库；升级前可备份 DSH 配置。

### 从源码同时安装 DSH 和 UE 插件

GitHub 的 **Download ZIP** 和自动生成的 **Source code** 归档使用同一套精简规则。需要开发源码、`install-dsh.bat` 或 `unreal/` 目录时，请克隆完整仓库。

```powershell
git clone --depth 1 https://github.com/ddd104/dsh-bridge-unreal.git
Set-Location dsh-bridge-unreal
```

已有完整仓库、Node.js 和 npm 时，可在 Windows 上一次安装两端。先启动过一次 DSH Desktop，随后完全退出 DSH 并关闭目标 UE 工程。在仓库根目录执行以下命令，将示例路径换成自己的 UE 5.8 项目路径。

```powershell
.\install-dsh.bat "D:\UnrealProjects\MyGame\MyGame.uproject"
```

脚本构建并安装本地 DSH 包，将完整仓库中的 UE 插件源码、运行时和知识工具放进指定工程。无需下载 GitHub 的 UE 压缩包。完成后按下方第 4、5 项编译并启用 UE 插件，再重新打开 DSH。省略项目参数时只安装 DSH 端。

## 第二步：将 DSHUnrealBridge 导入 UE 5.8 项目

已经编译并启用 UE 插件的项目可跳到下一步。新项目可通过 DSH 设置安装，或手动复制本仓库的 UE 插件源码。

### 通过 DSH 设置安装

关闭目标项目的 Unreal Editor，在 **设置 → Unreal Bridge → UE 插件安装** 中选择项目目录或填写 `.uproject` 的绝对路径。检查工程后点击 **下载并安装到此项目**。安装器校验 ZIP 的大小和 SHA256，同一缓存可用于多个项目。更新时将旧插件备份到工程的 `Saved/DSHUnrealBridgeBackups/`，并保留知识配置与缓存。

安装器从[本仓库的 UE 0.5.5 公开发行页](https://github.com/ddd104/dsh-bridge-unreal/releases/tag/ue-v0.5.5)下载源码包，无需 GitHub 登录或令牌。也可手动下载 [DSHUnrealBridge-0.5.5-Win64-source.zip](https://github.com/ddd104/dsh-bridge-unreal/releases/download/ue-v0.5.5/DSHUnrealBridge-0.5.5-Win64-source.zip)，将其中的 `DSHUnrealBridge` 文件夹解压到工程的 `Plugins/` 下。安装后仍需使用 UE 5.8 编译插件，纯蓝图工程也需要完成这一步。

Windows 下，公开下载沿用系统为 GitHub 和下载节点配置的 HTTP 或 HTTPS 代理。已启用 Node 环境代理时优先沿用该配置。安装器不会修改系统代理或其他插件的网络设置。

### 导入、编译与启用

1. 确认目标项目使用 **UE 5.8**，然后关闭该项目的 Unreal Editor。
2. 在 `.uproject` 文件所在的项目根目录创建 `Plugins` 文件夹；已存在时直接使用。
3. 若已通过 DSH 设置或 UE 发行包安装，直接检查插件路径。若从完整仓库手动导入，将 `./unreal/DSHUnrealBridge/` **整个文件夹**复制到项目的 `Plugins` 下，确保插件描述文件位于 `Plugins/DSHUnrealBridge/DSHUnrealBridge.uplugin`。
4. 使用 **UE 5.8** 和对应的 C++ 构建环境编译项目的 Editor 目标，再打开项目。如果提示模块缺失或需要重新编译，先完成编译；不能使用其他 UE 版本的插件 DLL。
5. 在 UE 的 **编辑 → 插件（Edit → Plugins）** 中搜索并启用 **DSH Unreal Bridge**。插件声明依赖 `ModelContextProtocol`、`ToolsetRegistry`，并为 Editor 目标启用 `EditorToolset` 与 `SlateInspectorToolset`，提供核心蓝图、材质及 Slate 工具。其他领域按需启用相应工具集，完整目录取决于工程实际配置。按 UE 提示重启编辑器。

导入后的目录结构应为：

```text
MyProject/
├─ MyProject.uproject
└─ Plugins/
   └─ DSHUnrealBridge/
      ├─ DSHUnrealBridge.uplugin
      ├─ Source/
      ├─ Config/
      ├─ Skills/
      ├─ ThirdParty/
      └─ Tools/
```

升级已有插件时，先备份工程中的 `Plugins/DSHUnrealBridge`，并保留该插件目录内自己修改过的 `Config/Knowledge/ProjectMemory.project.json`。

### 准备项目知识工具

项目知识功能还需要固定版本的 Node 运行时和已构建的知识工具。如果导入的插件尚未包含准备好的 `Runtime` 和工具构建产物：

1. 在本机安装 Node.js 22.23.5+（22.x）或 24.15.0+ 和 npm，并打开本仓库根目录。
2. 在**本仓库根目录**运行以下命令，下载并校验固定版本的 Node 运行时、构建配套知识工具。

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\prepare-knowledge.ps1
   ```

3. 将本仓库 `./unreal/DSHUnrealBridge/` 中准备好的 `Runtime`、`Tools` 目录复制到目标项目的 `Plugins/DSHUnrealBridge` 下，保持与该 UE 插件源码版本配套，然后重新打开项目。

原仓库的 `install-dsh.bat` 同时处理旧版 DSH 安装流程；已通过本仓库安装 DSH 端时，可按上面的步骤单独准备 UE 端。

自 DSH 0.6.5 / UE 0.5.5 起，默认开放当前 UE 注册的全部 MCP 叶子工具，包括脚本执行、Slate 交互和旧 DataTable 写入接口。工具描述提供可用性、只读属性及替代工具建议。两端共使用 40 项只读名单，其中包含该版本新增的 21 项精确只读查询。源仓库目录快照覆盖 52 个工具集、830 个叶子工具，实际数量以绑定工程为准。详见 [UE MCP 开放审计](./docs/mcp-coverage.md)。

DataTable 原生逐行写入、新增、改名、删除、复制、清空及嵌套容器修改继续支持预览、整批校验、失败回滚和撤销/重做，提交后不自动保存；局部修改优先使用这些原生工具。旧 MCP DataTable 写入会经 JSON 重写整表，脚本内部调用和其他通用 MCP 操作不具备原生补丁的逐项预览与统一回滚保证。参数说明见[工具与通信协议](./docs/protocol.md)。

## 第三步：绑定编辑器并添加候选资产

1. 打开 DSH 和已准备好的 UE 工程。
2. 在 DSH 中打开一个对话，找到聊天输入框上方的 **Unreal Editor** 面板；如果面板收起，点击展开按钮。
3. 在面板中选择目标编辑器，核对显示的工程和连接状态。每个对话独立绑定，切换对话后需检查绑定对象。
4. 在 UE 的 Content Browser 中右键一个或多个资产，选择 **添加到 DSH**，确认候选列表显示目标资产。可跨目录继续添加；普通浏览、选择或打开文件不会替换候选。DSH 面板中的 **移除** 和 **清空** 只改变候选列表，不删除实际资产。
5. 在关卡或蓝图编辑器中选择 Actor/组件，确认面板的 **实时对象** 区域显示同一对象。实时对象与候选资产分开显示；执行单个对象的任务时明确目标。
6. 发送下面的只读请求，完成首次连通检查：

   ```text
   读取当前绑定的 Unreal Editor 状态，告诉我工程、候选资产、实时对象和可用工具能力，不修改任何资产。
   ```

默认连接仅监听本机 `127.0.0.1:17891`。Windows 下，连接发现文件相对于当前用户本地应用数据目录（`LOCALAPPDATA`）的位置为 `DSHUnrealBridge/bridge.json`；正常使用不需要手动填写或复制令牌。

候选列表按编辑器实例维护，同一编辑器的多个对话共享，最多 256 项；同进程断线重连保留，完全重启 UE 后重新添加。资产重命名或删除时同步更新候选。旧版 UE 插件仍使用实时资产选择模式，需要更新并编译 UE 0.5.4 才能使用手动候选。

候选或选区变化只更新面板与本地缓存，不会自动向模型发送任务，也不代表授权修改全部候选。多开工程时以当前对话的绑定为准，先核对对象再提出修改请求。

## 第四步：在对话中操作 UE

可以直接使用自然语言。资产任务明确指定候选列表中的资产；运行状态和画面对比任务明确指定“实时对象”中的对象。

### 读取与解释

```text
读取候选列表中的 BP_Demo，说明 BeginPlay 的执行逻辑和它引用的主要资产，不做修改。
```

### 修改蓝图或材质

```text
在候选列表中 BP_Demo 的 BeginPlay 后增加 PrintString，打印 Hello。先读取当前图并预览修改，等我确认再应用，不要保存。
```

预览后确认目标与修改范围，再明确要求应用。检查 UE 中的编译结果和实际图内容，最后单独要求保存。原生蓝图、材质补丁不会自动保存资产；其他 MCP 工具是否包含保存行为，以该工具的说明为准。

### 分析运行状态

在 UE 中开始 PIE 或模拟，选中运行中的 Actor/组件，然后发送：

```text
读取当前运行实例的状态，检查组件可见性和变换，结合相关蓝图分析异常原因，不修改。
```

运行快照按请求采集，不是连续录像或执行轨迹。结束 PIE 后旧实例身份失效；重新运行需要重新选择对象。

### 对比参考图

上传参考图，在 UE 关卡中选择目标 Actor/组件，然后发送：

```text
将这张参考图与当前选中物体的编辑器画面对比，用中文说明色彩、形状和材质上的差异，不修改场景。
```

当前画面捕获支持编辑器关卡视口，不支持 PIE 游戏窗口截图。不同视角或构图的参考图用于辅助分析，不等同于像素验收。详见[局部画面对比](./docs/visual-comparison.md)。

### 查询项目资料与技能

知识库跟随当前对话绑定的 UE 工程。将 Wiki、设计说明和资料放入工程的 `ProjectKnowledge/`，在 **设置 → Unreal Bridge → 知识库** 中核对绑定工程与完整路径，再显式更新基础索引。多个对话绑定同一工程时共用知识库，缓存保存在 `Plugins/DSHUnrealBridge/Cache/Knowledge/<项目身份>/`。基础索引和普通查询不会自动重建文档向量。

支持 Wiki 元数据与链接、中文检索、带来源的文档片段，以及文本型 PDF 的物理页码和页内位置。通过 `read_document` / `read_chunk` 回读引用；扫描 PDF 需要另行 OCR。向量服务默认关闭，支持独立凭据、连接测试、手动构建与续作；启用且有有效向量索引时，混合检索可能为当前问题调用一次 Embedding，失败时回退基础检索。

匹配的 UE 插件可独立导出已保存资产快照，DSH 显式导入后可在编辑器离线时查询；资产包变化会使旧证据失效。实现与限制见 [Wiki 文档](./docs/knowledge-m2.md)、[向量设置](./docs/knowledge-m3.md)、[混合检索](./docs/knowledge-m4.md)、[UE 快照](./docs/knowledge-m5.md) 和 [PDF 引用](./docs/knowledge-pdf.md)。

项目技能仍由 DSH 会话工作区决定：将工作区设置为 UE 工程目录或其子目录，插件向上寻找 `.uproject` 并接入 `Plugins/DSHUnrealBridge/Skills`。可以请求“查询项目资料中角色移动系统的设计，并结合当前蓝图说明实现”。

完整工具行为与参数见[工具与通信协议](./docs/protocol.md)。

### 一键生成工程架构与功能归属 Wiki

1. 绑定 UE 工程后，打开 **设置 → Unreal Bridge → 知识库 → AI 生成项目 Wiki**，选择模型和主题，点击 **生成项目 Wiki**。默认模式按模块盘点源码、脚本、配置和资料，生成模块职责、功能归属、协作关系和导航，并报告覆盖范围与缺口。支持独立导出的 UE 会准备已保存资产的快照。
2. 独立模块最多并行三路。生成时复用现有文档解析器，可以在基础索引和 Embedding 尚未配置时运行。模型调用使用 DSH 中所选模型的配置。取消勾选 **全工程架构与功能归属** 可生成聚焦概览。
3. 审核差异、引用和缺口后，选择要保存的页面。草稿保存至工程的 `ProjectKnowledge/GeneratedWiki/`。保存前重新校验来源并保护人工修改。成功批次缓存在 `Plugins/DSHUnrealBridge/Cache/Knowledge/<项目身份>/WikiGeneration/v1/`，可跨进程复用。
4. 后续点击 **更新项目 Wiki**，重新盘点来源，只重算发生变化的模块、依赖这些声明的模块及相关总览。来源和配置一致且缓存有效时，更新无需调用模型。缺失页面可从缓存恢复，移除或改名的模块会生成可审核的停用说明。
5. 保存后点击 **更新基础索引**，可通过全文检索和原文回读使用新页面。需要语义检索时，再配置并显式更新向量索引。

## 设置、升级与卸载

在 **DSH 设置 → Unreal Bridge** 或插件行的配置入口调整执行权限、修复次数、任务预算、超时与缓存保留。

- 初次安装的 bundle 配置允许写入，原生写入批准选项为关闭。只读体验可关闭“允许修改 UE 资产和项目知识”；需要原生写入确认时开启“原生写入前请求批准”，其适用范围见设置说明。
- 0.6.5 默认允许 Slate 桌面交互；宿主配置中显式设置 `allowMcpDesktopInput: false` 仍会限制直接桌面输入并保留观察能力。该项属于静态宿主配置，不在热更新设置表单内。
- 权限与超时从下一次请求生效；预算和修复限制从下一轮用户任务生效。保存缓存设置本身不会删除文件。
- 升级 DSH 端时，按 DSH 插件页支持的更新或卸载重装流程操作，完成后重新打开 DSH。本地源码修改需重新构建并重新安装；GitHub 安装读取远端已推送的版本。
- 新功能如果报告 UE 能力不足，需要另外更新并重新编译 UE 插件，然后重启工程。
- 停用或卸载 DSH 端在插件页操作。该操作不会移除工程中的 UE 插件或项目资料。
- 要同时卸载两端，请先关闭目标工程和 DSH，再从仓库根目录执行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1 -Project "D:\UnrealProjects\MyGame\MyGame.uproject"`。UE 插件会移入工程的 `Saved/DSHUnrealBridgeBackups/`。

## 常见问题

| 现象 | 排查顺序 |
| --- | --- |
| GitHub 地址安装慢或失败 | 按 DSH 提示选择镜像，或下载第一步的 DSH 插件 ZIP，解压后从本地目录安装 |
| 安装成功但没有面板 | 确认插件已启用、DSH 为适配版本；完整退出 DSH（包括托盘）后重开，并打开一个对话 |
| 面板没有在线 UE | 确认 UE 插件编译并加载成功、两端运行于同一用户、没有另一份桥接进程占用端口；查看 DSH 和 UE 的错误日志 |
| 候选资产或实时对象不对 | 检查当前对话绑定的工程；资产需右键“添加到 DSH”，Actor/组件需重新选择，再核对面板中的对象路径 |
| UE 提示引擎版本不兼容 | 本插件仅支持 UE 5.8；请使用 UE 5.8 项目及该版本编译的插件，不支持其他引擎版本 |
| 提示 MCP 或某项能力不可用 | 核对 UE 端版本、`ModelContextProtocol` 及所需工具集；更新并编译 UE 插件后重启 |
| 技能或项目知识不可用 | 技能核对会话工作区和插件 `Skills`；知识库核对当前对话绑定工程、`ProjectKnowledge` 资料和基础索引状态；UE 旧知识路径还需准备好的 `Runtime` 与知识工具 |
| 写入超时或结果未知 | 先让 DSH 查询原请求状态并读取实际结果，避免直接重复相同修改 |

