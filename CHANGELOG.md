# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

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

[Unreleased]: https://github.com/sizhe03/dsh-appshot/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/sizhe03/dsh-appshot/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/sizhe03/dsh-appshot/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/sizhe03/dsh-appshot/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/sizhe03/dsh-appshot/releases/tag/v0.1.0
