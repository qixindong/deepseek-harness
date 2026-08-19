# Agent Note：通过回环 Web profile 运行的 Electron 桌面应用

状态：已实现

[English](2026-08-18-electron-loopback-desktop-app.md) | 中文

## 问题

仓库已经提供浏览器应用和完整的 `dsh web` profile，但没有桌面端入口。renderer 不能把 `dist/index.html` 当作孤立的 `file://` 页面加载：组装后的应用需要注入 `window.__DSH_BOOT__`、提供 client 插件 bundle、公开类型化 API route，并通过 Web 插件树拥有的 route 承载流式连接。早期 GUI 分层决策预留了 Electron IPC 载体，但仓库中并不存在 IPC 载体或 Electron 专用的模块交付实现。

## 决策

`apps/web` 负责 Vite renderer，`apps/desktop` 则负责 Electron 主进程、后端生命周期测试与发行构建器。桌面构建把主进程打包为 `apps/desktop/lib/main.js`；仓库命令 `pnpm desktop` 与 `pnpm desktop:built` 启动该入口。根命令 `pnpm build:desktop` 构建整个工作区，再委托桌面工作区完成打包，并把当前平台带版本号的 Electron 发行产物写入根目录的 `build/`。

`apps/desktop/assets/app-icon.png` 是桌面应用的图标源文件。主进程将它设置为应用窗口图标，发行构建器则把同一资产写入各平台安装包。Linux 安装包使用稳定的 `deepseek-harness-desktop` 桌面名称，使 Wayland 与 X11 桌面都能把运行窗口关联到已安装的启动项和图标。

主进程使用仓库要求的系统 `node` 启动构建后的 `apps/cli` 入口，参数为 `web --port 0`。开发运行使用源码仓库中的 CLI 和仓库根目录；打包运行使用内置的后端闭包和用户主目录。它等待 CLI 的规范 ready 行，然后在唯一的 `BrowserWindow` 中加载报告的 `127.0.0.1` URL。Node 可执行文件缺失、CLI 缺失、插件加载失败、ready 输出格式错误或后端提前退出时，启动会直接失败，不会改用其他传输或运行时。

`apps/desktop/scripts/` 下的桌面构建器会暂存 `@deepseek-ai/dsh` 及其生产依赖，从 `pnpm-workspace.yaml` 发现声明的工作区包，恢复 legacy deploy 目标中缺失的必需 `workspace:` 依赖和原生载荷，并将包链接替换为目标文件。构建 Linux 产物时，它优先使用工作流构建的 `node-pty/build/Release/pty.node`，否则使用已安装的目标预构建文件 `node-pty/prebuilds/linux-<arch>/pty.node`。它会在闭包物化和 Electron 资源复制后递归验证必需的生产依赖。Legacy deploy 会用过滤后的生产设置改写 pnpm 根工作区状态缓存，因此无论部署成功还是失败，暂存流程都会恢复该缓存原有的准确内容。`pnpm` 子进程通过当前 Node 可执行文件运行其 JavaScript 入口，因此 Windows 暂存不依赖命令 shim 的 shell 行为。暂存的 Electron shell 没有包依赖，因此 Electron Builder 禁用依赖重建；它不会针对外层工作区执行生产安装。打包后的主进程只读取 `resources/backend/lib/bin.js`，不会从源码仓库或全局安装中解析 CLI。

桌面进程在完整生命周期内拥有该子进程。启动过程中退出会取消启动并等待子进程结束；ready 后退出会发送终止信号，并等待子进程结束后才完成 Electron 关闭。后端意外退出会终止桌面应用。这样，浏览器与桌面应用在最外层 shell 以下使用完全相同的组装方式，每条插件 route、启动 manifest 转换和 WebSocket 在两个应用中都有同一个所有者。

renderer 启用 context isolation 与 sandbox，禁用 Node integration。主进程拒绝权限请求、新窗口、webview 和选定回环 origin 之外的导航。声明 `XDG_SESSION_TYPE=wayland` 的 Linux session 会显式选择 Electron 的 Wayland Ozone 后端。

## 考虑过的替代方案

**通过 `file://` 加载 `dist/` 并添加 IPC。** 该方案需要新的 fetch／stream 载体，还需要 Electron 侧实现启动 manifest 转换和运行时插件 bundle route 的等价能力。只实现 fetch 会得到一个无法组装随附 client 插件树的桌面壳；完整实现所有 route 则会在 IPC 尚无产品需求时重复现有载体。

**通过 Electron utility process 或内嵌 Node 模式运行 CLI。** 这些运行时无法保留本 pnpm 源码仓库中 vendored Loader 所需的插件解析。声明的系统 Node 本来就是源码开发的前置要求，并执行与 `dsh web` 相同的构建后 CLI，因此桌面入口直接使用它，并在它缺失时报告错误。

**在 Electron 主进程中挂载后端。** 这会混合 Electron 窗口生命周期与 Cordis 应用生命周期，并把后端失败变成主进程失败。子进程界限保留 CLI 的现有组装，并为关闭过程提供一个明确的进程所有者。

**在系统浏览器中打开 Web URL。** 这仍然是 `dsh web` 体验，不能提供桌面应用生命周期或 renderer 隔离。

## 测试

- 后端单元测试固定 Node 调用、ready 行精确解析、ready 前失败、启动取消、pipe 缺失和 spawn 失败行为。
- Client TypeScript project、renderer bundle 和 Electron bundle 均从声明的源码 face 完成构建。
- `.github/workflows/desktop.yml` 会执行不可变依赖安装，并在 pull request、`master` 推送和手动触发时分别于 Linux x64、macOS arm64 和 Windows x64 上运行根目录打包命令。AppImage、deb、DMG 与 NSIS 安装包会分别保留为七天有效的 Actions 产物；缺少任一安装包都会让对应上传步骤失败。
- Linux 烟测在当前 Wayland session 中启动构建后的 Electron 入口，观察 Electron ready，等待真实 Web profile 报告回环 URL，加载 renderer，并仅在后端子进程被回收后退出。

## 后果

- 浏览器与桌面客户端运行同一个组装后的 Web profile，包括相同的运行时插件图和协议路径。
- 根打包命令在 Linux 上生成 AppImage 和 deb 包，在 macOS 上生成 DMG，在 Windows 上生成 NSIS 安装包，文件名包含版本、平台和架构。安装包包含 dsh 依赖闭包，但明确保留对受支持系统 Node 的要求；Node 缺失是可见的启动失败。
- 运行时 client 插件 loader 会注入内联启动脚本，并求值所获取的闭包 bundle。严格的 `script-src` 策略会阻断随附 UI，因此桌面应用保留 Electron 的 CSP 缺失警告。可正式发布的发行版必须替换这些执行路径或提供经过评审的策略；本实现不会用 `unsafe-eval` 压掉警告。
- 每次启动桌面应用都会打开一个临时回环监听；它不会绑定 LAN 地址，端口也不固定。
- 只有具体需求足以支持完整实现客户端交付与流式职责，而不只是 unary fetch 时，IPC 才作为未来载体保留。
