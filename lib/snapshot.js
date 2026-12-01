/**
 * Snapshot orchestration: hotkey in, image plus text out.
 */
import { captureWindow, windowAlive, windowMinimised, windowTitle } from './capture.js'
import { encodePngAsync } from './png.js'
import { accessibilityTree } from './uia.js'
import { buildAppshotEnvelope, imageName } from './appshot.js'
import { applicationOf } from './window.js'

export async function takeAppshot(hwnd, { captureText = true, notify } = {}) {
  const started = Date.now()

  if (!windowAlive(hwnd)) {
    notify?.('The window was closed before it could be captured.', 'error')
    return null
  }

  const title = windowTitle(hwnd)

  if (windowMinimised(hwnd)) {
    notify?.('That window is minimised. Restore it and capture again.', 'error')
    return null
  }

  // Start UIA extraction BEFORE PrintWindow so both overlap in wall-clock time.
  const uiaStarted = Date.now()
  let uiaMs = 0
  const treePromise = captureText
    ? accessibilityTree(hwnd)
        .then((res) => {
          uiaMs = Date.now() - uiaStarted
          return res
        })
        .catch(() => {
          uiaMs = Date.now() - uiaStarted
          return { text: '', nodes: 0, available: false }
        })
    : Promise.resolve({ text: '', nodes: 0, available: false })

  const capStarted = Date.now()
  let capture
  try {
    capture = captureWindow(hwnd)
  } catch (error) {
    notify?.(`Could not capture that window: ${message(error)}`, 'error')
    return null
  }
  const captureMs = Date.now() - capStarted

  const pngStarted = Date.now()
  let pngMs = 0
  const pngPromise = encodePngAsync(capture.pixels, capture.width, capture.height).then((buf) => {
    pngMs = Date.now() - pngStarted
    return buf
  })

  const [png, tree] = await Promise.all([pngPromise, treePromise])

  const axText = tree.text
  const axNodes = tree.nodes
  const textStatus = !captureText ? 'disabled'
    : !axText.trim() ? 'unavailable'
    : tree.truncated === true ? 'partial' : 'complete'

  const application = applicationOf(hwnd)
  const appName = application.name || title || 'unknown'

  const at = new Date(started)
  const name = imageName(appName, title, at)
  const envelope = buildAppshotEnvelope({
    appName,
    windowTitle: title,
    imageName: name,
    axText,
    textStatus,
    method: capture.method,
  })

  return {
    png,
    name,
    text: envelope,
    width: capture.width,
    height: capture.height,
    windowTitle: title,
    application: { pid: application.pid, exe: application.exe, name: application.name },
    source: capture.source ?? null,
    method: capture.method,
    axNodes,
    axEngine: tree.engine || 'uia',
    axTruncated: tree.truncated === true,
    textStatus,
    timings: { captureMs, pngMs, uiaMs },
    elapsedMs: Date.now() - started,
  }
}

function message(error) {
  if (error && typeof error === 'object' && 'message' in error) {
    return String(error.message)
  }
  return String(error)
}
