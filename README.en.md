# Appshots · DeepSeek Harness

[![npm version](https://img.shields.io/npm/v/dsh-appshot.svg)](https://www.npmjs.com/package/dsh-appshot)
[![npm downloads](https://img.shields.io/npm/dm/dsh-appshot.svg)](https://www.npmjs.com/package/dsh-appshot)
[![license](https://img.shields.io/npm/l/dsh-appshot.svg)](./LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6fed)](#install)

Press both Ctrl keys to send the frontmost window — image *and* the text it exposes — straight into the conversation.

[中文](README.md) · [Install](#install) · [Usage](#usage) · [Releases](https://github.com/sizhe03/dsh-appshot/releases/latest) · [Report a problem](https://github.com/sizhe03/dsh-appshot/issues/new)

**This is not a screenshot.** A screenshot has one source: pixels. Text has to be guessed back out of them with OCR, and anything OCR misses is lost.

Appshots reads two independent sources: the **image** from `PrintWindow`, and the **text** from the system accessibility tree — structured data the application reports about itself.

- **Text outside the viewport is included.** A long page shows a few rows; the accessibility tree holds all of it.
- **No OCR.** No misread characters, no blurred code snippets.
- **Structure, not a wall of text.** The model can tell a heading from a button, and knows which option is selected.
- **Image only?** That app may not expose accessibility information (some games, canvas-rendered UIs). Appshots degrades to a screenshot there — not a bug in the plugin.
- **Incomplete right after DSH starts?** Electron's accessibility tree stays dormant until first requested. Wait a few seconds and capture again.

![Example: a GitHub repository page](docs/example-appshot.png)

> Capturing a GitHub repository page. The window image is on the left; the prompt also receives the full control tree that window reported — repository name, branch, tag count, commit count, and whether each file is a directory or a file, which the image does not show.

## Install

1. Search for **应用快照 (Appshots)** in the DSH plugin marketplace and install it.
2. Restart DSH.
3. Bring any window forward and press both Ctrl keys.

Or install from [npm](https://www.npmjs.com/package/dsh-appshot):

```bash
npm install dsh-appshot
```

> A restart is required. Host-side code loads at startup.

## Usage

1. Bring the window you want to the front.
2. Press **both Ctrl keys** (one on each side, not the same key twice).
3. You hear a shutter, DSH comes forward, and the image plus a text chip appear in the composer.
4. Type your question and send.

To drop a capture, remove the image with its **×** and the text chip with its own **×**. They are independent objects.

### Shortcut

Default `Ctrl + Ctrl`. Set it to **None** in settings to switch it off; changing it back does not require a restart.

### Where captures go

| Option | Behaviour |
| --- | --- |
| Automatic | Reuse the recent conversation, otherwise open a new one |
| Current | Always into the current conversation |
| New | Always open a new conversation |

Captures taken within **60 seconds** count as one reading session and land together. The window measures time spent on that window, not message activity.

### Naming

**Appshots** names the feature; **an appshot** is one snapshot it produces — the way a screenshot relates to screenshots. The envelope tag stays `<appshot>` because it carries one capture.

## What gets captured

Two independent channels:

| Channel | API | Product | Needs the app's cooperation |
| --- | --- | --- | --- |
| Image | `PrintWindow` | The window's own pixels | No |
| Text | UI Automation / MSAA | The control tree the app exposes | **Yes** |

The image is taken from the window itself, so overlapping windows do not affect it.

The text channel picks between two engines:

| Engine | When | Reads |
| --- | --- | --- |
| UIA | Most apps (Chrome, Firefox, Telegram, WinUI) | Hierarchy, type, state, value, continuous page text |
| MSAA | Apps UIA cannot read (self-drawn UIs such as WorkBuddy) | Hierarchy, type, state |

The signal is **whether the UIA walk finished**, not the node count. A window closed to UIA burns the budget and gets truncated; one that is readable finishes cleanly.

## Known limits

**Image only.** When an app does not expose accessibility information — some canvas rendering, games, or apps with accessibility explicitly disabled.

**Incomplete on the first capture after DSH starts.** Electron keeps its tree dormant until first requested. The official implementation behaves the same way.

**`ID:` on Qt apps can be a long class path**. When the same long value repeats and a lookup table saves space, each node carries an `ID-ref:` pointing to the complete ID. Other long IDs show their first 80 characters and `[truncated]`.

## Privacy

- Everything is local: capture, tree read, PNG encoding. **No network.**
- A capture only enters the conversation after you send it.
- A captured window may contain sensitive text (address bar, account name, chat content). Check before sending.

## Platform

Windows 10 / 11. Depends on Win32 (`PrintWindow`, `SetWindowsHookEx`, UI Automation). No cross-platform implementation.

## More

[Issues](https://github.com/sizhe03/dsh-appshot/issues/new) · [Design notes](docs/DETAIL.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [MIT license](LICENSE)
