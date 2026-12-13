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
    const settle = (value) => {
      clearTimeout(timer)
      worker.off('message', onReadyMessage)
      worker.off('error', onReadyError)
      worker.off('exit', onReadyExit)
      resolve(value)
    }
    const timer = setTimeout(() => settle(false), 5000)
    const onReadyMessage = (message) => {
      if (message?.type === 'ready') {
        installed = message.installed === true
        log?.(`worker hook installed=${installed}`)
        settle(installed)
      }
    }
    const onReadyError = (error) => {
      log?.(`worker error: ${error && error.message ? error.message : error}`)
      settle(false)
    }
    const onReadyExit = (code) => {
      log?.(`worker exited during startup code=${code}`)
      settle(false)
    }
    worker.on('message', onReadyMessage)
    worker.on('error', onReadyError)
    worker.on('exit', onReadyExit)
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

  await ready

  // A worker thread must not keep the host alive on its own.
  worker.unref()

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
      }, 800).unref?.()
    },
  }
}
