# 第三方来源

本插件分发或依赖以下第三方组件。各自的许可与归属如下。

## 运行时依赖

| 组件 | 许可 | 用途 |
| --- | --- | --- |
| [koffi](https://koffi.dev/) | MIT | Node 与 Win32 之间的 FFI 调用。插件通过这些调用使用 `PrintWindow`、`SetWindowsHookEx`、`GetForegroundWindow` 等系统接口 |

`koffi` 附带平台专用的二进制包（`@koromix/koffi-win32-x64`），仅在 Windows 上安装。

## 系统接口

插件调用 Windows 操作系统自带的公开接口，不捆绑任何微软二进制：

| 接口 | 来源 |
| --- | --- |
| `user32.dll` | 窗口枚举、前台切换、`PrintWindow`、低级键盘钩子 |
| `kernel32.dll` | 进程信息查询（`OpenProcess`、`QueryFullProcessImageNameW`） |
| UI Automation | 通过 PowerShell 的 `Add-Type` 加载系统自带的 `UIAutomationClient` / `UIAutomationTypes` |
| MSAA | 通过 `oleacc.dll` 的 `AccessibleObjectFromWindow` / `AccessibleChildren` |

文字提取的实现在 [`lib/uia-worker.ps1`](../lib/uia-worker.ps1)，是一个内联 C# 的常驻 PowerShell 进程。

## 开发依赖

无。测试使用 Node.js 内置的 `node:test`。

## 字体与图形

`icon.svg` 与 `docs/` 下的示意图为原创，不含第三方字体或图标资源。示意图中的文字由系统字体渲染。

## 关于「Appshots」这个名字

「Appshots」作为功能名称参考了 OpenAI ChatGPT / Codex 桌面应用的同类特性。本插件是独立实现，与 OpenAI 无关联，也不包含其任何代码或资源。

## 许可

本插件以 MIT 许可发布，见 [LICENSE](../LICENSE)。
