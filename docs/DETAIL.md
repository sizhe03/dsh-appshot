# 设计说明

记录每个关键取舍背后的实测依据。改动某个常数之前先读这里，多数参数不是随便定的。

## 定位：应用快照，不是截图

这不是措辞讲究，它决定了文档里大半的实现为什么长这样。

截图工具只有一个数据来源——屏幕像素。本插件有两个，且互相独立：

| 通道 | 接口 | 产物 | 是否需要目标应用配合 |
|---|---|---|---|
| 画面 | `PrintWindow` | 窗口自身像素 | 不需要 |
| 文字 | UI Automation / MSAA | 应用主动暴露的控件树 | **需要** |

截图线程用物理像素读取窗口矩形，再按 DWM 提供的可见边界裁剪。125% 缩放的实机上，最大化浏览器的窗口矩形是 1938×1048，裁剪后的 1920×1030 与原版 Appshots 的同类样张一致。

第二个通道是全部复杂度的来源：双引擎（UIA/MSAA）切换、常驻 PowerShell worker、C# 内联编译、唤醒时序、预算控制——这些都不是为了「截图」，而是为了把应用**自己报告的**结构化信息取出来。

它换来的是截图拿不到的东西：

- 屏幕外的文字（无障碍树覆盖整页，不受可视区域限制）
- 无 OCR 误差（文字是结构化数据，不是像素猜测）
- 控件语义（类型、层级、状态、`Value`）
- 链接目标与附加操作（`Value` 记录控件报告的地址，`Secondary Actions` 记录可用的展开、折叠和滚动操作）
- 可操作性（`AutomationId` 能定位到具体控件）

Firefox 会报告同一窗口的后台标签文档。抓取时跳过标记为不可见的顶层文档，继续遍历当前文档中屏幕外的内容。Word 的编辑区单独提供正文，优先读取该区域可保留第二页等屏幕外文本。`TextPattern` 正文达到长度上限时，仍保留控件树中可以读取的文本节点，快照标记为部分抓取。

反过来，这也解释了 README 里写明的退化路径：**目标应用不暴露无障碍信息时，第二个通道取不到数据，功能退化为只有图**。这不是缺陷，是那条通道的边界。WorkBuddy 那类自绘界面正好落在这里，所以文档第四节专门讲 MSAA 兜底。

因此判断一处改动是否合理时，标准不是「截图能不能做到」，而是**「这条通道还能不能拿到应用报告的原始信息」**。`AutomationId` 那一节就是这个标准的一个例子：按特征过滤类名路径看起来很划算，但它丢掉了应用真实报告的内容，所以撤销。

## 工作流

```
用户按左右 Ctrl
   │
   ├─ worker 线程：全局键盘钩子检测到双 Ctrl
   │     ↓ postMessage
   ├─ Host 主线程：获取前台窗口并抓图
   │     ↓
   │   GetForegroundWindow() 取当前窗口句柄
   │     ↓
   │   PrintWindow(PW_RENDERFULLCONTENT) 抓像素
   │   成功抓到画面后播放快门音（可关闭）
   │     ↓
   │   常驻 PowerShell worker：取无障碍树
   │     ↓
   │   封装 <appshot> 信封
   │     ↓
   │   入队并推送（SSE）
   │
   └─ Client：收快照 → 图片进附件栏 + @ 芯片进输入框
          ↓
       用户发送 → 芯片的序列化结果（完整语义树）进 prompt
          ↓
       消息气泡里：UserText 规则认领那段文本，渲染成可展开卡片
```

## 一、热键为什么用全局钩子

`RegisterHotKey` 对「修饰键 + 同族右键」返回注册成功但不触发：

| 组合 | 注册 | 触发 |
|---|---|---|
| `MOD_CONTROL` + `VK_C` | 成功 | 有 |
| 无修饰 + `VK_F9` | 成功 | 有 |
| `MOD_ALT` + `VK_RALT` | 成功 | **0 次** |
| `MOD_CONTROL` + `VK_RCONTROL` | 成功 | **0 次** |

改用 `WH_KEYBOARD_LL` 低级钩子。

## 二、钩子必须在 worker 线程且必须泵消息

`WH_KEYBOARD_LL` 绑定安装线程，Windows 通过该线程的消息队列派发回调。DSH 主进程跑 Node 事件循环，没有 Win32 消息循环。

| 安装位置 | 装上 | 收到按键 |
|---|---|---|
| Host 主线程 | 是 | **0 次** |
| worker 线程（无消息泵） | 是 | **0 次** |
| worker 线程 + `PeekMessage` 泵 | 是 | 每次 |

泵每 4ms 排空一次队列。没有泵时回调一次也不派发。

## 三、识别 DSH 窗口：类名不够，标题也不够

`Chrome_WidgetWin_1` 是所有 Electron 应用共用的窗口类。开发机上同时开着 5 个：

```
DeepSeek Harness / ChatGPT / WorkBuddy / Edge / Gemini
```

靠类名会随机命中，所以第一层判据是**窗口标题包含 `DeepSeek Harness`**。

但标题也不够，这一点是实际踩到的：

```
<user>/<repo>: Generate images and videos in DeepSeek Harness with your Muse
account. ... - Google Chrome
```

一个在 Chrome 里打开的、标题提到 DSH 的 GitHub 页面。它的标题同样包含 `DeepSeek Harness`，`EnumWindows` 先枚举到谁就返回谁。

失败现象很有误导性：`SetForegroundWindow` 对那个 Chrome 窗口**真的成功了**，日志照常打印 `raised=true`，但用户按 Ctrl 时 Chrome 本来就在前台，所以看起来「什么都没发生」。抓取内容是正常的，只有抬窗没效果。

现在的判据是**三层**：

1. 窗口类名在 `Chrome_WidgetWin_1` 等 Electron 类里
2. 标题包含 `DeepSeek Harness`
3. **窗口所属进程是本进程的可执行文件**

第三条用 `process.execPath` 取自己 exe 的文件名，与 `applicationOf(hwnd)` 查到的拥有进程文件名比对。Electron 打包后 `execPath` 就是应用主程序，这正是拥有窗口的那个进程。

抬窗需要 `AttachThreadInput` 借用前台线程的输入状态，否则 `SetForegroundWindow` 返回失败。另外按键未释放时 Windows 也拒绝移动前台窗口，所以先等 Ctrl 抬起。

**排查提示：** 抬窗「报告成功但没效果」时，先确认抬的是不是你以为的那个窗口。打印目标 hwnd 的标题和进程名，比看返回值有用。

## 四、抓取顺序：先抓完，再抬窗

抬窗会把目标窗口压到后台，Chromium 随之销毁无障碍树。原始实现的顺序是「先抬窗再抓」或「并行」，结果目标窗口的树读出来几乎是空的。

现在 `await captureDone` 保证抓取完成后才抬窗。

## 五、双通道无障碍树

### 判据

```csharp
bool uiaSawPage = !best.Truncated;
```

UIA 遍历**是否正常结束**是唯一判据。

实测依据：

| 窗口 | 耗时 | Truncated | 节点 |
|---|---|---|---|
| npm 页面 | 192ms | false | 85（干净） |
| WorkBuddy | 1440ms | true | 26（仅窗口外壳） |

读得到的页面会收尾，读不到的会耗尽预算。这比数节点更可靠——WorkBuddy 的 26 个外壳节点能通过任何「大于 N」的阈值。

也**不依赖界面语言**：曾用 `best.Text.IndexOf("Document")` 判断，中文环境下输出的是「文档」，判据失效。

### UIA 通道的优化

三处，每一处都有对照数据：

| 改动 | 效果 |
|---|---|
| `TreeWalker` 遍历 → `FindAll` | 474ms → 165ms |
| 逐属性读取 → `CacheRequest` 批量 | 351ms → 188ms |
| Pattern 探测按控件类型过滤 | 951ms → ~150ms |

第三处最关键。原实现对每个节点都试 3 种 Pattern，每次都是跨进程调用且大多失败。现在只对可能支持的元素探测——代价是极少数状态标注可能缺失，但文字一行不少。

### 不要对 Pattern 用 CacheRequest

把 `ValuePattern` / `ExpandCollapsePattern` 加进 `CacheRequest`，会让 Chromium 的 provider 在 `FindAll` 期间对**每个节点**探测这些 pattern，大 DOM 上直接超时（实测 8 秒且返回空）。

CacheRequest 只放 6 个基础属性，Pattern 单独按需探测。

### 不要跳过 offscreen 容器

曾加过「offscreen 容器不再下钻」以省预算。结果 Chromium 会把 Document 下的包装 Group 标记为 offscreen，整页正文被切掉：

| | npm 节点 | 网页 DOM ID |
|---|---|---|
| 跳过 offscreen | 86 | 0 |
| 不跳过 | 294 | 27 |

## 六、为什么需要 MSAA

部分 Electron 应用（WorkBuddy）不向 UIA 暴露页面内容，只给窗口外壳。这类窗口的渲染子窗口 `Chrome_RenderWidgetHostHWND` 通过 MSAA 能读到完整树。

### 两个必须踩过的坑

**`AccessibleChildren` 的第一个参数必须是 `object`，不能是 `IAccessible`。** Chromium 返回的 `VT_DISPATCH` 包装对象无法强转成 `IAccessible`，用 `IAccessible` 声明会让递归在第一层断掉，整棵树塌成一行。

**唤醒要针对渲染子窗口，绑定要针对顶层窗口。** 对顶层窗口发 `WM_GETOBJECT` 不会激活 provider；但对渲染子窗口唤醒后再 `FromHandle` 顶层窗口，会让绑定直接失效（`ElementNotAvailableException`）。

## 七、AutomationId 的处理

短 ID 随节点输出。长 ID 先比较原始完整值，重复值在节省输出长度时写入节点列表末尾的 ID 表，节点用 `ID-ref:` 指向表项。表内的完整值以 JSON 字符串编码。其余长 ID 仍保留前 80 字符并标 `[truncated]`。

浏览器给的是紧凑选择器（`nav-bar`、`movie_player`），Qt 给的是控件类名链（`class Core::Sandbox.class MainWindow...`），后面这种在一个 Telegram 窗口里有 867 个，完整输出约 187000 字符。

此前逐节点截断后降到约 112100 字符。许多节点仍重复同一前缀，截断后相同的前缀也可能来自不同的原始值。

曾尝试按特征过滤掉类名路径，结果是 Telegram 从 900+ 个 ID 降到 6 个。这个做法无法判断「哪个 ID 是调用方真正需要的」，所以撤销。

## 八、文本如何进入 prompt

**否决的方案：**

| 方案 | 问题 |
|---|---|
| `.txt` 文件附件 | 模型只收到一行路径，必须自己调工具读 |
| 直接写进输入框草稿 | 几千字符撑爆输入框 |
| 单附件同时带图带文 | DSH 的内容块是扁平的，`ImageAttachmentRef` 没有文本字段 |

**采用的方案：`@` 引用 + `codec.serialize`**

引用是公开扩展点（`@文件` 就是这么实现的）。序列化结果原样进入 prompt 正文。

**呈现：`userText` 规则 + 自定义节点**

序列化出的 `<appshot>...</appshot>` 用 `ctx.uiConversation.userText.register()` 认领，注册的组件渲染成可展开卡片。模型拿到全文，用户看到一张卡。

## 九、交付时序

**轮询 + SSE 并存。**

Host 侧通过 `/appshot/events` 主动推送，Client 同时保留 `/appshot/pending` 轮询作为兜底，快轮询 120ms、空闲退避 1500ms。

早期只有轮询且间隔 800ms，一次 180ms 的抓取要等近一秒才出现在输入框。

## 十、设置页

注册到 `settings.section`。**`label` 字段必填**——没有它，左侧导航只渲染图标不显示名称。图标通过 `settings.section.icon` 单独注册，id 必须与 section 的 id 一致。

「截取后回到窗口」没有开关：不抬窗的话用户只听到声音、看不到任何东西，它是功能的一部分而非偏好。

## 实测性能

| 场景 | 节点 | 耗时 |
|---|---|---|
| npm 页面（UIA） | 325 | 451ms |
| YouTube（UIA） | 322 | 408ms |
| Firefox（UIA） | 109 | 95ms |
| DSH 自身（UIA） | 300+ | 760-950ms |
| WorkBuddy（MSAA） | 873 | 774ms |

抓图 15-25ms，PNG 编码 15-130ms（取决于尺寸），瓶颈始终在无障碍树读取。

## 常数一览

| 常数 | 值 | 位置 | 依据 |
|---|---|---|---|
| 总预算 | 450ms | `uia-worker.ps1` | 必须小于请求超时 |
| 请求超时 | 1500ms | `uia.js` | 预算的三倍余量 |
| Pattern 预算 | 120ms | `uia-worker.ps1` | 超时即停止探测 |
| 钩子消息泵 | 4ms | `hotkey-worker.js` | 低于此值无额外收益 |
| 触发冷却 | 700ms | `index.js` | 防止长按重复触发 |
| 内联 `AutomationId` 上限 | 80 字符 | `uia-worker.ps1` | 重复长 ID 可查表读取完整值 |
| 快轮询 | 120ms | `client.js` | 感知延迟上限 |
| 空闲轮询 | 1500ms | `client.js` | 空闲时不制造流量 |
| 「最近会话」窗口 | 60s | `client.js` | 与官方行为一致 |
| 语义树深度 | 32 | `uia-worker.ps1` | 更深只增加噪音 |
| 节点上限 | 2500 | `uia-worker.ps1` | 安全阀而非正常限制 |
