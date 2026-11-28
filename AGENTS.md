# 给接手这个项目的 AI

## 第一条，也是最重要的一条

**任何形式的发布，都必须等维护者明确下令。**

这条优先于「把任务做完」的倾向。详见 [docs/RELEASE.md](docs/RELEASE.md)。

会改变外部可见状态的动作，即使看起来只是流程中的一小步，也算发布：

- `npm publish`（任何版本号）
- `git push` / `git push --tags`
- 推标签（会触发 `publish.yml` 自动发布）
- 触发 `oidc-rehearsal`（会向 registry 写临时版本）

**提交到本地仓库不算发布。**

## 授权是有级别的

维护者说「你去做就行」时，先判断这句话覆盖到哪一层：

| 说法 | 通常覆盖 | 不覆盖 |
|---|---|---|
| 「你去做」 | 建仓库、配 remote、写文件、本地提交 | 推远程、发包、打标签 |
| 「发布 0.x.y」 | 该版本的完整发布流程 | 下一个版本 |
| 「修一下这个 bug」 | 改代码、跑测试 | 任何外发动作 |

不确定就问一句。一次询问的成本远低于一次误发，而发布不可逆。

## 这个项目是什么

DSH 插件：按左右两个 Ctrl，把最前窗口的**画面**和它向系统暴露的**无障碍树**一起送进对话。

**它不是截图工具。** 文字走 UIA/MSAA 而不是 OCR，所以屏幕外的内容、控件类型、链接目标、整页连续文本都能拿到。目标应用不暴露无障碍信息时退化为只给图。

命名约定：**Appshots** 是功能名（复数），**appshot** 是单份快照（单数），`<appshot>` 标签也用单数。

## 动手前值得读的

| 文件 | 内容 |
|---|---|
| [docs/DETAIL.md](docs/DETAIL.md) | 每个关键取舍的实测依据。**改常数前必读**，多数值不是随便定的 |
| [docs/RELEASE.md](docs/RELEASE.md) | 发布规矩与检查清单 |
| [lib/window.js](lib/window.js) | 抬窗的三层判据，注释里写了为什么标题匹配不够 |

## 已经踩过的坑（别再踩）

这些在 DETAIL.md 有完整记录，这里只列最容易被重新引入的：

- **不要把 Pattern 加进 `CacheRequest`** —— 会让 Chromium 对每个节点探测 pattern，大页面直接超时返回空
- **不要跳过 offscreen 容器** —— Chromium 把整页正文包在标记为 offscreen 的 Group 里，跳过会切掉整个页面
- **不要靠节点数判断抓取是否成功** —— WorkBuddy 的 26 个外壳节点能通过任何阈值；判据是 `Truncated`
- **不要对渲染子窗口唤醒后再绑定顶层窗口** —— 会让 `FromHandle` 直接失效
- **不要用标题识别 DSH 窗口** —— 浏览器里打开任何提到 DSH 的页面都会命中，必须校验进程

## 测试

```bash
npm test    # 16 个测试，测 lib/appshot.js 的纯函数
```

测的是会静默出错的部分：Windows 非法文件名字符、信封注入、空树、超长标题。Win32 抓取路径无法在 CI 跑，这部分靠 DETAIL.md 里的实测记录。

## 验证指令

```bash
node --check index.js && node --check client.js
npm test
# PowerShell 语法
powershell -c "[System.Management.Automation.Language.Parser]::ParseFile('lib/uia-worker.ps1',[ref]$null,[ref]$e); if($e){$e}else{'OK'}"
```
