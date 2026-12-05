# Appshots for DeepSeek Harness

**A screenshot shows what’s on screen. An appshot can also read text outside the visible area.** On Windows, press both Ctrl keys together to add the current window image and the text its app exposes to your DSH draft. When the app exposes it through Windows accessibility, DSH can read paragraphs farther down the same page or ones you’ve already scrolled past.

For example, if a Telegram channel has 800 messages, an appshot shows the current view and can include offscreen messages that Telegram has loaded and exposed to the system.

[Install](#install) · [Examples](#examples) · [Capture coverage](#capture-coverage) · [Changelog](CHANGELOG.md) · [中文](README.md)

## Install

In DSH for Windows, search the plugin marketplace for **应用快照 (Appshots)** and restart DSH after installing or updating. The plugin requires DSH `>=0.2.2-rc.5 <0.3.0-0` and is distributed as `dsh-appshot`. [npm](https://www.npmjs.com/package/dsh-appshot)

1. Bring the window you want to share to the front.
2. **Press the left and right Ctrl keys together.** DSH comes forward and adds the capture to your draft.
3. Review the image and text, add your question, then send.

In **Settings → Appshots**, you can turn off the shortcut, shutter sound, or text capture. You can also send drafts to the current chat, a new chat, or let DSH choose based on recent chat activity. The image and text can be removed separately from the draft.

## Examples

### Telegram public channel

![Public Telegram post with the article illustration partly visible and its summary below the screen](docs/example-telegram.png)

The image shows the top of the post and part of its illustration. **The same appshot reads the offscreen link preview summary**, which mentions Apple Watch and Android smartwatches. You can ask DSH “Which watches does this update support?” This example uses the public web preview without an account. [Public post](https://t.me/s/telegram/449)

### Microsoft Paint

![Microsoft Paint showing mountains, the sun, and a red-roofed house](docs/example-appshot.png)

Ask “Where is the house with the red roof?” The window image shows the colors, positions, and drawing.

## Capture coverage

- **Browsers and document editors** can provide the image, body text, and control information. Tested with Chrome, Edge, Firefox, Word, and Notepad.
- **Canvases, games, and custom interfaces** may provide only menus, toolbars, or the image. Text coverage depends on the app’s accessibility support and the time available for the read.
- **A partial-text notice** means the draft still contains the available text and image. If capture falls back to a screen copy, the card warns about possible overlapping content.

Capture and encoding run locally. Review the draft before sending, since a window can expose addresses, documents, or account information.

[Troubleshooting](docs/TROUBLESHOOTING.md) · [Design notes](docs/DETAIL.md) · [Report an issue](https://github.com/sizhe03/dsh-appshot/issues/new) · [MIT license](LICENSE)
