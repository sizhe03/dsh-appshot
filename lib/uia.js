/**
 * Accessibility tree via a pre-warmed, self-healing resident PowerShell + C# UIA worker.
 *
 * If a target app hangs a COM call past requestTimeoutMs (1500ms), the stuck
 * worker is killed and respawned in the background so subsequent captures stay
 * fast and unblocked.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

export class UiaWorker {
  #child = null
  #queue = []
  #buffer = ''
  #pending = null
  #ready = null
  #failed = false
  #disposed = false
  #onReady = null
  #cancelStartup = null
  #log = null

  /** @param {object} [options] - worker options. */
  constructor({ startupTimeoutMs = 15000, requestTimeoutMs = 1500, log = null } = {}) {
    this.startupTimeoutMs = startupTimeoutMs
    this.requestTimeoutMs = requestTimeoutMs
    this.#log = typeof log === 'function' ? log : null
  }

  async #ensure() {
    if (this.#failed || this.#disposed) return false
    if (this.#ready) return this.#ready

    const script = path.join(here, 'uia-worker.ps1')

    this.#ready = new Promise((resolve) => {
      let settled = false
      let child = null

      const settle = (ok) => {
        if (settled) return
        settled = true
        if (this.#onReady === onReadyHandler) {
          this.#onReady = null
          this.#cancelStartup = null
        }
        clearTimeout(timer)
        if (!ok && this.#child === child) this.#failed = true
        resolve(ok)
      }

      const onReadyHandler = () => {
        this.#log?.('uia worker READY')
        settle(true)
        this.#pump()
      }

      const timer = setTimeout(() => {
        this.#log?.('uia worker startup timed out')
        settle(false)
        if (child && this.#child === child) {
          this.#child = null
          this.#ready = null
          try {
            child.kill()
          } catch {}
        }
      }, this.startupTimeoutMs)
      timer.unref?.()
      this.#onReady = onReadyHandler
      this.#cancelStartup = () => settle(false)

      try {
        child = spawn(
          'powershell.exe',
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        )
        this.#child = child
        this.#buffer = ''
      } catch (err) {
        this.#log?.(`uia worker spawn failed: ${err?.message || err}`)
        settle(false)
        return
      }

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        if (this.#child !== child) return
        this.#onData(chunk)
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        const text = String(chunk || '').trim()
        if (text) this.#log?.(`uia stderr: ${text.slice(0, 300)}`)
      })
      child.on('error', (err) => {
        if (this.#child !== child) return
        this.#log?.(`uia worker error: ${err?.message || err}`)
        settle(false)
      })
      child.on('exit', (code) => {
        if (this.#child !== child) return
        this.#log?.(`uia worker exited code=${code}`)
        this.#child = null
        this.#ready = null
        settle(false)
        this.#failAll('worker exited')
      })
    })

    return this.#ready
  }

  /** Kill a hung PowerShell worker and spin up a fresh replacement in the background. */
  #recycle(reason) {
    this.#log?.(`uia worker recycling (${reason})`)
    const old = this.#child
    this.#child = null
    this.#ready = null
    this.#failed = false
    this.#buffer = ''
    this.#onReady = null

    if (old) {
      try {
        old.kill()
      } catch {}
    }

    if (!this.#disposed) {
      void this.#ensure()
    }
  }

  #onData(chunk) {
    this.#buffer += chunk
    let index
    while ((index = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, index).trim()
      this.#buffer = this.#buffer.slice(index + 1)
      if (!line) continue

      if (line === 'READY') {
        this.#onReady?.()
        continue
      }

      const pending = this.#pending
      if (!pending) continue
      this.#pending = null
      try {
        pending.resolve(JSON.parse(line))
      } catch {
        pending.resolve({ ok: false, error: 'unparseable worker reply' })
      }
      this.#pump()
    }
  }

  #failAll(reason) {
    if (this.#pending) {
      this.#pending.resolve({ ok: false, error: reason })
      this.#pending = null
    }
    while (this.#queue.length > 0) {
      const item = this.#queue.shift()
      item.resolve({ text: '', nodes: 0, available: false })
    }
  }

  #pump() {
    if (this.#pending || this.#queue.length === 0 || !this.#child) return
    const item = this.#queue.shift()
    const timer = setTimeout(() => {
      if (this.#pending && this.#pending.timer === timer) {
        this.#pending = null
        item.resolve({ text: '', nodes: 0, available: false })
        this.#recycle(`timeout ${this.requestTimeoutMs}ms`)
      }
    }, this.requestTimeoutMs)

    this.#pending = {
      timer,
      resolve: (reply) => {
        clearTimeout(timer)
        if (!reply || reply.ok !== true) {
          if (reply?.error) this.#log?.(`uia reply error: ${reply.error}`)
          item.resolve({ text: '', nodes: 0, available: false })
          return
        }
        const text = typeof reply.text === 'string' ? reply.text : ''
        item.resolve({
          text,
          nodes: reply.nodes || 0,
          available: text.length > 0,
          engine: typeof reply.engine === 'string' ? reply.engine : 'uia',
          ms: reply.ms ?? null,
          truncated: reply.truncated === true,
        })
      },
    }

    try {
      this.#child.stdin.write(`${item.request}\n`)
    } catch {
      clearTimeout(timer)
      this.#pending = null
      item.resolve({ text: '', nodes: 0, available: false })
      this.#recycle('stdin write failed')
    }
  }

  warmup() {
    if (this.#disposed || this.#failed) return
    void this.#ensure()
  }

  async extract(hwnd, { backgroundMsaaOnly = false, signal } = {}) {
    if (this.#disposed) return { text: '', nodes: 0, available: false }
    const ok = await this.#ensure()
    if (!ok || !this.#child || signal?.aborted) return { text: '', nodes: 0, available: false }

    // Koffi can return the unsigned bits of a sign-extended HWND. The
    // PowerShell worker parses a signed Int64 before constructing the IntPtr.
    const handle = typeof hwnd === 'bigint' ? BigInt.asIntN(64, hwnd) : hwnd
    const request = backgroundMsaaOnly ? `MSAA ${handle}` : String(handle)
    return new Promise((resolve) => {
      this.#queue.push({ request, resolve })
      this.#pump()
    })
  }

  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.#cancelStartup?.()
    this.#failAll('disposed')
    const child = this.#child
    this.#child = null
    this.#ready = null
    if (!child) return
    try {
      child.stdin.write('QUIT\n')
      child.stdin.end()
    } catch {}
    setTimeout(() => {
      try {
        if (!child.killed) child.kill()
      } catch {}
    }, 1500).unref()
  }
}

let shared = null
let backgroundMsaa = null
const BACKGROUND_MSAA_TIMEOUT_MS = 750

/** Pre-warm the shared UIA worker at plugin startup with diagnostic logging. */
export function warmupAccessibility(log = null) {
  if (!shared) shared = new UiaWorker({ log })
  shared.warmup()
}

export function accessibilityTree(hwnd) {
  if (!shared) shared = new UiaWorker()
  return shared.extract(hwnd)
}

/** Prepare an isolated, optional probe so a blocked MSAA call cannot recycle UIA. */
export function prepareBackgroundMsaa(hwnd) {
  if (!backgroundMsaa) {
    backgroundMsaa = new UiaWorker({ requestTimeoutMs: BACKGROUND_MSAA_TIMEOUT_MS })
  }
  const worker = backgroundMsaa
  worker.warmup()
  return async () => {
    const controller = new AbortController()
    let deadline
    try {
      return await Promise.race([
        worker.extract(hwnd, { backgroundMsaaOnly: true, signal: controller.signal }),
        new Promise((resolve) => {
          deadline = setTimeout(() => {
            controller.abort()
            resolve({ text: '', nodes: 0, available: false })
          }, BACKGROUND_MSAA_TIMEOUT_MS)
        }),
      ])
    } finally {
      clearTimeout(deadline)
    }
  }
}

export function disposeAccessibility() {
  shared?.dispose()
  backgroundMsaa?.dispose()
  shared = null
  backgroundMsaa = null
}
