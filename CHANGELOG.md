# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.2.4] — 2026-12-13

- 适配 DeepSeek Harness 0.3.x：`engines.dsh` 放宽至 `>=0.2.2-rc.5 <0.4.0-0`，补充 `dsh.manifestVersion: 1`、`dsh.bundle.platforms: ["win32"]` 与顶层图标字段，移除客户端 `immediately: true` 标记。
- `koffi` 加载链优先兼容 DSH 0.3 打包后的 `app.asar.unpacked` 路径，HTTP 路由优先复用 0.3 宿主已鉴权的 `peer` 并保留对 0.2.x `connection.admit` 的回退；投递快照前先通过 `canInsertReferences()` 检查输入框是否可插入引用。
- 修复全局热键多项问题：生效自定义 `cooldownMs`、忽略长按连发，并在触发前校验另一侧 Ctrl 的真实按键状态，避免经 UAC 或锁屏漏收抬起事件后单按 Ctrl 误触发。
- 修复标题含 `&`、`"`、`<`、`>` 时快照卡片和剪贴板文本显示原始 XML 实体的问题，修复深色模式下设置页原生下拉框选项的对比度，并为普通聊天消息的 `userText` 匹配增加快速路径。
- 加固资源与生命周期清理：为 SSE 心跳增加断连与异常保护、启动超时时清理无障碍工作进程、释放 GDI 句柄前做空值保护、确保 `AttachThreadInput` 精确配对解绑，并在退出路径补充定时器 `.unref()`。

## [0.2.3] — 2026-12-06

- 打开菜单或对话框时，Chrome 等应用的 TextPattern 只返回对话框内容。此前快照会把无障碍树里的整页正文一并省略，现在只省略与文档文本逐行完全相同的静态文字，网页正文照常保留。
- 文字抓取进程兼容旧宿主发送的无符号窗口句柄，避免 Telegram 等窗口只留下截图。
- 应用快照设置页新增 Telegram 公开频道演示，展示截图和屏幕外文字怎样一起进入草稿。
- 快照画面短闪后缩进实际的附件缩略图，并遵循系统的减少动态效果设置。
- 成功抓到窗口画面后才播放快门音。
- 演示视频和封面在首次请求时读取一次并缓存，拖动进度不再重复读盘。

## [0.2.2] — 2026-12-06

- 快照记录无障碍接口提供的链接目标、控件值，以及展开、折叠和滚动操作。链接地址随各自控件输出，密码控件的值不会写入快照。
- Windows 计算器和设置的快照标注实际应用。Word 直接读取当前文档的正文，Firefox 保留当前页面的屏幕外文字并排除后台标签页的文档内容。
- 截图使用物理像素并裁去系统的不可见窗口边框。高 DPI 下保留实际窗口分辨率。
- 浏览器和编辑器可读取更长的正文。达到正文长度上限时标记部分抓取，并保留无障碍树能提供的其余文本。
- 无障碍工作进程超时后，待处理的抓取由替代进程继续执行。关闭插件时会结束尚在启动的抓取。
- 修复部分 Windows 窗口句柄在读取无障碍文字时解析失败的问题。
- 酷狗主窗口的前台文字为空或被截断时，保留已取得的画面和文字，再从后台尝试补读同一窗口的 MSAA 内容。补读由独立进程处理，最多等待 750 毫秒。取消了按截断和节点数触发的全局前台补读。
- 无障碍文字未标记截断时，快照用 `text-status="captured"` 和 `text-coverage="unknown"` 告知模型。正常快照卡片只显示窗口信息，旧草稿发送时也会转换旧的 `complete` 标签。
- 更新中英文项目主页，提前展示安装步骤，并用 Telegram 公开频道和 Windows 画图的实拍样张演示文字与画面抓取。

## [0.2.1] — 2026-12-01

### 修复

- **补上 `engines.dsh` 声明。** 之前只声明了 `engines.node`，没有限定宿主版本。插件调用 `connection.admit`，这个方法在当前安装的 `dsh-client-connection@0.2.2-rc.5` 里已经存在（同版本也提供 `connection.requestRejection`），所以下限写 `>=0.2.2-rc.5`，上界按市场里其他插件的惯例写 `<0.3.0-0`。没有这个声明时，市场安装无法判断宿主是否满足要求。
- **CI 的 manifest 检查加了 `engines.dsh`。** 这类遗漏不会有任何报错，只会让安装落到不满足条件的宿主上，所以放进检查项。

### 说明

0.2.0 已经包含完整的路由准入校验，这一版只补声明，没有行为变化。

## [0.2.0] — 2026-12-01

这一版是 0.1.3 之后第一次实质性变更。0.1.3 及更早版本的 HTTP 路由没有 DSH 准入校验，请在升级到 0.2.0 之前不要对不可信页面开放。

### 安全

- **所有 HTTP 路由要求 DSH 准入校验。** 四条路由（`/appshot/events`、`/appshot/image`、`/appshot/pending`、`/appshot/settings`）现在统一经 `appshotRequestRejection`：只接受本机回环地址，交给 `connection.admit` 判定连接身份，并要求 `principal.kind === 'owner'`。DSH 的 `isTrustedApiRequest` 会额外拒绝 `sec-fetch-site: cross-site` 并校验 Origin 同源，因此浏览器中打开的第三方页面无法调用这些路由。

### 新增

- **设置持久化。** 快捷键、抓取文字、提示音、接收位置四项现在存到 `<DSH_HOME>/appshot/settings.json`，重启后保留。写入使用临时文件加 rename 的原子替换，权限 0600。读取时按白名单校验，非法值被丢弃而不是写回。
- **信封新增 `text-status` 属性。** 无障碍文字被截断或取不到时，信封会标明状态，模型因此知道信息不完整，而不是把缺失当成"没有内容"。
- **信封新增 `capture-method="screen"`。** 像素回退到屏幕复制时标注出来，因为那种情况下截图可能包含遮挡窗口。

### 修复

- **`AutomationId` 重复值折叠。** 之前每个节点都内联完整的 ID，而 Qt 应用（如 Telegram）会把同一个祖先类名链分配给成百上千个节点。实测一个 Telegram 窗口 915 行里只有 2 个不同的 ID 值，ID 部分占 77.9%（91,500 / 117,460 字符）。现在重复 ≥2 次的长 ID 折叠为 `ID-ref: N`，完整值集中在末尾的 `AutomationId table` 里。同一份数据从 117,460 降到约 35,300 字符（**降 69.9%**），内容零丢失。折叠带三重保护：原始值不比被替换的内联字段长才折叠；表项加进去反而变长就回退；总节省不超过表头开销就整表放弃。

### 测试

从 16 项增加到 31 项，新增覆盖设置的读写与白名单、客户端与服务端行为、ID 折叠的边界。

## [0.1.3] — 2026-11-28

**这一版没有改变任何产品行为。** 它只改了英文显示名和文档。

这次发布是个反例，记录在这里以免重演：文案改动不值得单独占一个版本号。按理它应该和下一个有实质变化的版本一起发。

### 变更

- 英文显示名 `Appshot` → `Appshots`。功能名用复数，单份产物仍叫 appshot，`<appshot>` 信封标签不变。
- README 补充说明 60 秒窗口的用途：连拍属于同一段阅读，应落在同一条对话里。

### 教训

0.1.0 到 0.1.3 四个版本都是在执行其他任务时顺手发出的，没有经过维护者下令。规矩见 [`docs/RELEASE.md`](docs/RELEASE.md)。

## [0.1.2] — 2026-11-28

**验证 OIDC 发布路径。** 代码与 0.1.1 相同。

### 背景

0.1.0 和 0.1.1 都走手动 `npm publish`，Trusted Publisher 配好了但从未真正执行过。这一版推标签触发工作流，让 `publish` 作业在无 token 的环境下完成发包。

### 结果

第一次失败，报 `ENEEDAUTH`。原因不是凭据：`package.json` 缺 `repository` 字段，npm 无从匹配 trusted publisher。加上后重跑，`publish` 作业全程通过，产物带 provenance 签名。

## [0.1.1] — 2026-11-28

**补 `repository` 字段。** 这是 OIDC 能工作的前提。

### 修复

- `package.json` 加上 `repository` / `homepage` / `bugs`。缺 `repository` 时 npm 在 OIDC 交换前就拒绝，报错是 `ENEEDAUTH`，看起来像没登录，实际是没声明来源仓库。

## [0.1.0] — 2026-11-28

首个版本。

### 功能

- 按左右两个 Ctrl 抓取最前台窗口，画面和无障碍树一起送进 DSH 输入框。
- 双引擎：UIA 优先，MSAA 兜底。判据是遍历是否正常结束，不是节点数。
- 三种投递模式：自动（60 秒内连拍归同一会话）、当前会话、新会话。
- 设置页：快捷键可关、投递模式、是否附带窗口文字、是否播放提示音。

### 已知边界

- 目标应用不暴露无障碍信息时退化为只给图。
- DSH 冷启动后第一次抓取可能不完整。
- Qt 应用的 `ID:` 是类名路径，截到 80 字符并标 `[truncated]`。

[Unreleased]: https://github.com/sizhe03/dsh-appshot/compare/v0.2.3...HEAD
[0.2.3]: https://github.com/sizhe03/dsh-appshot/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/sizhe03/dsh-appshot/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/sizhe03/dsh-appshot/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/sizhe03/dsh-appshot/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/sizhe03/dsh-appshot/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/sizhe03/dsh-appshot/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/sizhe03/dsh-appshot/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/sizhe03/dsh-appshot/releases/tag/v0.1.0
