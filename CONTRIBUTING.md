# 参与贡献

这个插件通过 Win32 和 UI Automation 驱动真实的窗口，所以最需要帮助的地方是**报告哪些窗口抓不出来**——尤其是那些看起来像插件坏了、实际是那个应用没暴露无障碍信息的情况。

## 通过什么方式

- 遇到故障时，请写明应用、操作步骤、实际结果、插件和 DSH 版本。[报告故障](https://github.com/sizhe03/dsh-appshot/issues/new/choose)
- **安全漏洞** —— **不要开公开 issue**，走 [`SECURITY.md`](SECURITY.md) 里的私密报告通道。
- **想改代码** —— 直接开 PR。改动涉及抓取参数时，先读 [`docs/DETAIL.md`](docs/DETAIL.md)，多数常数不是随便定的。

**这个项目没有客服邮箱。** 所有讨论都留在仓库里，这样别人遇到同样的问题能搜到答案。

## 报告问题前

请先确认这几点，能省掉大量来回：

1. **重启过 DSH 吗？** Host 侧代码在启动时加载，装完或更新后不重启不生效。
2. **是不是 DSH 刚启动？** Electron 的无障碍树首次被请求前是休眠的，冷启动后立刻抓只能拿到窗口外壳。等几秒再抓试试。
3. **能贴出日志末尾吗？** `%USERPROFILE%\.dsh\appshot\appshot.log` 的最后几行。里面有尺寸、耗时、节点数、引擎、是否截断，**不含窗口内容**。

**不要贴**：窗口里的敏感内容（地址栏 URL、账号名、聊天记录）。报告时截取相关部分即可。

## 报告什么

有用的报告长这样：

> 应用：Telegram（Qt）
> 现象：有文字层，但只到聊天列表，看不到消息正文
> 版本：dsh-appshot 0.1.3 / DSH 0.2.2-rc.5
> 日志：`captured 1938x1048 ... nodes=109 engine=uia ...`（不是 800+ 的那种完整树）
> 补充：同一个窗口，我手动用 Inspect.exe 看是有完整树的

**没有日志也没关系**，说清「哪个应用、什么现象」就有用——不同应用走哪条通道、能读到多少，是这个项目最需要积累的知识。

## 改代码

```bash
npm test    # 16 个测试，测 lib/appshot.js 的纯函数
```

提交前请确认：

```bash
node --check index.js && node --check client.js
npm test
```

改动 `lib/uia-worker.ps1` 时，请额外核对 PowerShell 语法：

```powershell
[System.Management.Automation.Language.Parser]::ParseFile(
  'lib/uia-worker.ps1', [ref]$null, [ref]$e); if ($e) { $e } else { 'OK' }
```

这个文件是内联 C# 编译的，语法错误不会在编辑时暴露，只会在运行时静默降级到 PowerShell 回退实现——那个回退能跑，但数据是错的。**这是本项目最容易踩的坑。**

## 发布

**发布必须等维护者下令。** 见 [`docs/RELEASE.md`](docs/RELEASE.md)。
