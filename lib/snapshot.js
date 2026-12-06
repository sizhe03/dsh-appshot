/**
 * Snapshot orchestration: hotkey in, image plus text out.
 */
import { captureWindow, windowAlive, windowMinimised, windowTitle } from './capture.js'
import { encodePngAsync } from './png.js'
import { accessibilityTree, prepareBackgroundMsaa } from './uia.js'
import { appshotTextStatus, buildAppshotEnvelope, imageName } from './appshot.js'
import { applicationOf, classOf } from './window.js'

export async function takeAppshot(hwnd, { captureText = true, onCapture, moveToBackground, notify } = {}) {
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

  const application = applicationOf(hwnd)
  const canSupplementText = captureText && moveToBackground &&
    application.name?.toLowerCase() === 'kugou' && classOf(hwnd).toLowerCase() === 'kugou_ui'
  const emptyTree = { text: '', nodes: 0, available: false }
  let uiaMs = 0
  async function readTree() {
    const uiaStarted = Date.now()
    try {
      return await accessibilityTree(hwnd)
    } catch {
      return emptyTree
    } finally {
      uiaMs = Date.now() - uiaStarted
    }
  }

  // Retain the ordinary foreground result even when the optional provider fails.
  const foregroundTree = captureText ? readTree() : emptyTree

  const capStarted = Date.now()
  let capture
  try {
    capture = captureWindow(hwnd)
  } catch (error) {
    notify?.(`Could not capture that window: ${message(error)}`, 'error')
    return null
  }
  const captureMs = Date.now() - capStarted
  onCapture?.()
  const readBackgroundMsaa = canSupplementText ? prepareBackgroundMsaa(hwnd) : null

  const pngStarted = Date.now()
  let pngMs = 0
  const pngPromise = encodePngAsync(capture.pixels, capture.width, capture.height).then((buf) => {
    pngMs = Date.now() - pngStarted
    return buf
  })

  const [png, foregroundResult] = await Promise.all([pngPromise, foregroundTree])
  let tree = foregroundResult

  if (readBackgroundMsaa && tree.engine !== 'msaa' && (tree.truncated || !tree.text.trim())) {
    let raised = false
    try {
      raised = await moveToBackground()
    } catch {
      // The foreground result is still usable when DSH cannot be raised.
    }
    if (raised === true && windowAlive(hwnd)) {
      const startedMsaa = Date.now()
      const extra = await readBackgroundMsaa().catch(() => emptyTree)
      uiaMs += Date.now() - startedMsaa
      if (extra.nodes > 2 && extra.text.trim() && extra.text.trim() !== tree.text.trim()) {
        tree = tree.text.trim()
          ? {
              text: `${tree.text}\n\nAdditional MSAA text (same window):\n${extra.text}`,
              nodes: tree.nodes + extra.nodes,
              engine: `${tree.engine || 'uia'}+msaa`,
              truncated: tree.truncated || extra.truncated,
            }
          : extra
      }
    }
  }

  const axText = tree.text
  const axNodes = tree.nodes
  const textStatus = appshotTextStatus(captureText, tree)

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
