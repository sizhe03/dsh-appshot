/**
 * Hotkey host: owns the worker that holds the global hook.
 *
 * The hook itself lives in `hotkey-worker.js`; this side only starts it,
 * forwards presses, and tears it down. Keeping the split explicit means a
 * future platform port can swap the worker without touching the capture path.
 */
import { Worker } from 'node:worker_threads'

/**
 * Start the global left+right Control hotkey.
 *
 * @param {object} options - hotkey options.
 * @param {() => void} options.onTrigger - called on each press, on this thread.
 * @param {number} [options.cooldownMs] - minimum gap between presses.
 * @param {(line: string) => void} [options.log] - diagnostic sink.
 * @returns {Promise<{installed: boolean, dispose: () => void}>} the hotkey handle.
 */
export async function startHotkey({ onTrigger, cooldownMs = 700, log }) {
  const worker = new Worker(new URL('./hotkey-worker.js', import.meta.url), {
    workerData: { cooldownMs },
  })

  let installed = false
  let disposed = false

  const ready = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 5000)
    worker.once('message', (message) => {
      if (message?.type === 'ready') {
        clearTimeout(timer)
        installed = message.installed === true
        log?.(`worker hook installed=${installed}`)
        resolve(installed)
      }
    })
    worker.once('error', (error) => {
      clearTimeout(timer)
      log?.(`worker error: ${error && error.message ? error.message : error}`)
      resolve(false)
    })
  })

  worker.on('message', (message) => {
    if (message?.type === 'trigger' && !disposed) {
      try {
        onTrigger()
      } catch (error) {
        log?.(`trigger handler failed: ${error && error.message ? error.message : error}`)
      }
    }
  })

  worker.on('error', (error) => {
    log?.(`worker died: ${error && error.message ? error.message : error}`)
  })

  // A worker thread must not keep the host alive on its own.
  worker.unref()

  await ready

  return {
    installed,
    dispose() {
      if (disposed) return
      disposed = true
      try {
        worker.postMessage({ type: 'shutdown' })
      } catch {
        // Already terminated.
      }
      setTimeout(() => {
        try {
          worker.terminate()
        } catch {
          // Nothing to reclaim.
        }
      }, 800)
    },
  }
}
