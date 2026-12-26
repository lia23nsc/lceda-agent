# Desktop 0.5.0 · Windows x64

[中文入门](../README.zh-CN.md) · [English quick start](../README.md)

源码随项目根目录一起使用。请在干净的发行源码目录构建，基于 `c8b3da9` 的内核增量以当前校验清单为准。工具链为 Node.js 24.21.0 Windows x64 和 Electron 44.9.0 Windows x64。请先从各自发行渠道取得并核对完整运行时和许可。脚本只从本机复制文件，不下载依赖或读取私有模型配置。

From the desktop directory, provide paths to the two extracted Windows x64 runtime folders. The Node folder must include node.exe and LICENSE. The Electron folder must include electron.exe, locales, LICENSE and LICENSES.chromium.html. Use a clean, reviewed source tree with the matching core revision. The script creates a separate build folder and prints its location.

```powershell
.\build.ps1 -ElectronDir 'C:\SDK\electron-v44.9.0-win32-x64' -NodeDir 'C:\SDK\node-v24.21.0-win-x64'
```

- `source/client.js` and `source/ui` contain the renderer. Run `node source/build.cjs` after edits.
- `runtime/resources/app` contains the Electron main process, preload bridge, worker and version metadata.
- `lucide` contains the UI icons and their license. The project logo is separate.
- `checks/route-models.mjs` tests provider selection with temporary configuration and no network calls.

受控 Beta 客户端的反馈入口位于“偏好设置”。“提交本地反馈”只写入本机用户数据目录，“导出脱敏诊断包”由用户选择保存位置后生成 JSON。两项均不自动上传，分享前请人工检查包内容。

生成 ZIP 后保留同名 SHA-256 文件。自行构建的压缩包受运行时来源和文件时间戳影响，摘要通常与预览包不同。不要提交 SDK、生成的压缩包、测试回执、工程或个人配置。

Beta 2 updates the source build only. The downloadable beta 1 desktop uses its original core. Named profiles are available in the research CLI. The desktop build checks all files listed in core-c8b3da9.sha256, including the original package metadata in pinned-package.txt. Use the extracted source archive or preserve LF line endings.
