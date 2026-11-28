/**
 * Host half: own the hotkey, capture snapshots, and push them to the client.
 *
 * Performance architecture:
 * - Pre-warms both the resident C# UIA worker and the PNG worker thread on boot.
 * - Caches GetAsyncKeyState FFI binding once instead of re-binding per keypress.
 * - Pushes completed snapshots immediately via SSE (/appshot/events) and serves
 *   raw binary PNGs via /appshot/image?id=... (eliminating 1500 ms polling and
 *   Base64 JSON overhead). Keeps /appshot/pending as a compatible fallback.
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const MAX_PENDING = 8
const MAX_IMAGE_CACHE = 16

const LOG_DIR = join(homedir(), '.dsh', 'appshot')
const LOG_FILE = join(LOG_DIR, 'appshot.log')

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    writeFileSync(LOG_FILE, line, { flag: 'a' })
  } catch {
    // Diagnostics must never break the capture path.
  }
}

export const name = 'appshot'
export const inject = ['webServer']

/** Cached GetAsyncKeyState binding so key-release polling pays zero FFI setup. */
let cachedGetAsyncKeyState = null
async function getAsyncKeyStateFn() {
  if (cachedGetAsyncKeyState) return cachedGetAsyncKeyState
  const { default: koffi } = await import('./lib/ffi.js')
  const user32 = koffi.load('user32.dll')
  cachedGetAsyncKeyState = user32.func('int16_t GetAsyncKeyState(int vKey)')
  return cachedGetAsyncKeyState
}

/**
 * Wait until no Ctrl key is held down.
 * @param {number} [maxWaitMs] - give up after this long.
 */
async function waitForKeyRelease(maxWaitMs = 600) {
  const GetAsyncKeyState = await getAsyncKeyStateFn()
  const VK_CONTROL = 0x11
  const VK_LCONTROL = 0xa2
  const VK_RCONTROL = 0xa3
  const down = (vk) => (GetAsyncKeyState(vk) & 0x8000) !== 0

  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    try {
      if (!down(VK_CONTROL) && !down(VK_LCONTROL) && !down(VK_RCONTROL)) return
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {object} [config] - plugin configuration.
 */
export async function apply(ctx, config = {}) {
  const { cooldownMs = 700 } = config

  const settings = {
    captureText: config.captureText !== false,
    sound: config.sound !== false,
    // Raising DSH is what makes a snapshot usable: the composer has to be in
    // front or the user sees a sound and nothing else. It is not a preference,
    // so it has no switch and no stored value.
    destination: config.destination ?? 'automatic',
    // 'ctrl-ctrl' or 'none'. Off leaves the hook installed but idle, so the
    // setting is reversible without reloading the page.
    hotkey: config.hotkey === 'none' ? 'none' : 'ctrl-ctrl',
  }

  /** Finished snapshots awaiting collection when no SSE client is attached. */
  const pending = []

  /** Recent PNG buffers served directly as binary image/png. @type {Map<string, Buffer>} */
  const imageCache = new Map()

  /** Connected SSE response streams. @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set()

  let busy = false

  let hotkey = null
  let takeAppshot = null
  let GetForegroundWindow = null
  let disposeAccessibility = null
  let disposePngWorker = null
  let playShutter = null
  let findDshWindow = null
  let raiseWindowFn = null
  let workerInstalled = false

  try {
    const hotkeyModule = await import('./lib/hotkey.js')
    const snapshotModule = await import('./lib/snapshot.js')
    const captureModule = await import('./lib/capture.js')
    const uiaModule = await import('./lib/uia.js')
    const pngModule = await import('./lib/png.js')

    takeAppshot = snapshotModule.takeAppshot
    GetForegroundWindow = captureModule.GetForegroundWindow
    disposeAccessibility = uiaModule.disposeAccessibility
    disposePngWorker = pngModule.disposePngWorker

    // Pre-warm UIA worker, PNG worker thread, and GetAsyncKeyState binding in the background.
    uiaModule.warmupAccessibility(log)
    pngModule.warmupPngWorker()
    void getAsyncKeyStateFn().catch(() => {})

    try {
      playShutter = (await import('./lib/sound.js')).playShutter
    } catch (error) {
      log(`sound unavailable: ${error && error.message ? error.message : error}`)
    }

    try {
      const windowModule = await import('./lib/window.js')
      findDshWindow = windowModule.findDshWindow
      raiseWindowFn = windowModule.raiseWindow
    } catch (error) {
      log(`window helpers unavailable: ${error && error.message ? error.message : error}`)
    }

    hotkey = await hotkeyModule.startHotkey({ cooldownMs, onTrigger, log })
    workerInstalled = hotkey.installed
    log(`hotkey ready installed=${hotkey.installed} cooldown=${cooldownMs}`)
  } catch (error) {
    log(`FATAL module load: ${error && error.message ? error.message : error}`)
    throw error
  }

  /** Build the JSON-serializable metadata payload for one snapshot. */
  function buildPayload(item, { includeBase64 = false } = {}) {
    const payload = {
      id: item.id,
      name: item.name,
      textName: item.textName ?? null,
      text: item.text ?? '',
      windowTitle: item.windowTitle,
      application: item.application ?? null,
      width: item.width,
      height: item.height,
      method: item.method,
      axNodes: item.axNodes,
      elapsedMs: item.elapsedMs,
      envelope: item.envelope,
      destination: item.destination ?? settings.destination,
      sourceX: item.source?.left ?? null,
      sourceY: item.source?.top ?? null,
      sourceWidth: item.source?.width ?? null,
      sourceHeight: item.source?.height ?? null,
      imageUrl: '/appshot/image',
    }
    if (includeBase64 && item.png) {
      payload.pngBase64 = item.png.toString('base64')
    }
    return payload
  }

  /** Push one snapshot to live SSE subscribers; returns true if at least one received it. */
  function broadcastSnapshot(item) {
    if (sseClients.size === 0) return false
    const frame = `event: appshot\ndata: ${JSON.stringify(buildPayload(item, { includeBase64: false }))}\n\n`
    let delivered = false
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res)
        continue
      }
      try {
        res.write(frame)
        delivered = true
      } catch {
        sseClients.delete(res)
      }
    }
    return delivered
  }

  function cacheImage(id, png) {
    imageCache.set(id, png)
    while (imageCache.size > MAX_IMAGE_CACHE) {
      const oldest = imageCache.keys().next().value
      imageCache.delete(oldest)
    }
  }

  function onTrigger() {
    if (busy) return
    if (settings.hotkey === 'none') return
    busy = true
    void (async () => {
      try {
        const hwnd = GetForegroundWindow()

        if (settings.sound) playShutter?.()

                let releaseCapture
        const captureDone = new Promise((resolve) => { releaseCapture = resolve })

const raisePromise =
          raiseWindowFn && findDshWindow
            ? (async () => {
                try {
                  const dsh = findDshWindow()
                  if (!dsh) return
                  await waitForKeyRelease()
                  // Raising DSH demotes the target window, and Chromium
                  // destroys its accessibility provider once it is no longer
                  // foreground. The capture must finish first or the tree read
                  // returns almost nothing.
                  await captureDone
                  const result = raiseWindowFn(dsh)
                  log(`raised dsh raised=${result.raised} wasMinimised=${result.wasMinimised}`)
                  if (!result.raised) {
                    await new Promise((resolve) => setTimeout(resolve, 80))
                    const retry = raiseWindowFn(dsh)
                    log(`raise retry raised=${retry.raised}`)
                  }
                } catch (error) {
                  log(`raise failed: ${error && error.message ? error.message : error}`)
                }
              })()
            : Promise.resolve()

        const shot = await takeAppshot(hwnd, { captureText: settings.captureText })
        releaseCapture()
        if (!shot) {
          log('capture produced no snapshot')
          await raisePromise
          return
        }

        const item = {
          id: crypto.randomUUID(),
          ...shot,
          destination: settings.destination,
          at: Date.now(),
        }
        cacheImage(item.id, item.png)

        // Push immediately over SSE if a client is listening; otherwise queue for poll/reconnect.
        const pushed = broadcastSnapshot(item)
        if (!pushed) {
          pending.push(item)
          while (pending.length > MAX_PENDING) pending.shift()
        }

        const t = shot.timings || {}
        log(
          `captured ${shot.width}x${shot.height} ${shot.png.length}B in ${shot.elapsedMs}ms ` +
            `(cap=${t.captureMs ?? '?'}ms png=${t.pngMs ?? '?'}ms uia=${t.uiaMs ?? '?'}ms) ` +
            `nodes=${shot.axNodes} engine=${shot.axEngine || 'uia'}${shot.axTruncated ? '(trunc)' : ''} method=${shot.method} pushed=${pushed} queued=${pending.length}`,
        )

        await raisePromise
      } catch (error) {
        log(`capture failed: ${error && error.message ? error.message : error}`)
      } finally {
        setTimeout(() => {
          busy = false
        }, 250)
      }
    })()
  }

  // Route: GET /appshot/events -> SSE stream pushing snapshots with <5ms latency.
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/appshot/events',
        handler(req, res) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          res.flushHeaders?.()
          res.write(': connected\n\n')
          sseClients.add(res)

          // Immediately flush any queued snapshots captured while disconnected.
          while (pending.length > 0) {
            const item = pending.shift()
            if (!item) break
            try {
              res.write(`event: appshot\ndata: ${JSON.stringify(buildPayload(item, { includeBase64: false }))}\n\n`)
            } catch {
              pending.unshift(item)
              break
            }
          }

          const keepAlive = setInterval(() => {
            if (res.writableEnded || res.destroyed) {
              clearInterval(keepAlive)
              sseClients.delete(res)
              return
            }
            try {
              res.write(': ping\n\n')
            } catch {
              clearInterval(keepAlive)
              sseClients.delete(res)
            }
          }, 25000)

          req.on('close', () => {
            clearInterval(keepAlive)
            sseClients.delete(res)
          })
        },
      }),
    'appshot: events sse route',
  )
  log('route registered at /appshot/events')

  // Route: GET /appshot/image?id=... -> raw binary PNG (zero Base64 overhead).
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/appshot/image',
        handler(req, res) {
          try {
            const headerId = req.headers?.['x-appshot-id']
            const url = new URL(req.url || '/appshot/image', 'http://localhost')
            const id = (typeof headerId === 'string' && headerId) || url.searchParams.get('id')
            const png = id ? imageCache.get(id) : null
            if (!png) {
              res.writeHead(404)
              res.end()
              return
            }
            res.writeHead(200, {
              'content-type': 'image/png',
              'content-length': String(png.length),
              'cache-control': 'no-store',
            })
            res.end(png)
          } catch {
            res.writeHead(400)
            res.end()
          }
        },
      }),
    'appshot: image route',
  )
  log('route registered at /appshot/image')

  // Route: GET /appshot/pending -> fallback poll endpoint (also carries imageUrl).
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/appshot/pending',
        handler(req, res) {
          const next = pending.shift()
          if (!next) {
            res.writeHead(204)
            res.end()
            return
          }
          const body = JSON.stringify(buildPayload(next, { includeBase64: false }))
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(body)
        },
      }),
    'appshot: pending route',
  )
  log('route registered at /appshot/pending')

  // Route: /appshot/settings -> GET current values, POST one change.
  ctx.effect(() => {
    try {
      const dispose = ctx.webServer.register({
        kind: 'exact',
        path: '/appshot/settings',
        handler(req, res) {
          try {
            if (req.method === 'POST') {
              let raw = ''
              req.on('data', (chunk) => {
                raw += chunk
                if (raw.length > 4096) raw = '{}'
              })
              req.on('error', () => {})
              req.on('end', () => {
                try {
                  const patch = JSON.parse(raw || '{}')
                  for (const key of ['captureText', 'sound']) {
                    if (typeof patch[key] === 'boolean') settings[key] = patch[key]
                  }
                  if (['ctrl-ctrl', 'none'].includes(patch.hotkey)) {
                    settings.hotkey = patch.hotkey
                  }
                  if (['automatic', 'current', 'new'].includes(patch.destination)) {
                    settings.destination = patch.destination
                  }
                  log(`settings updated ${JSON.stringify(settings)}`)
                } catch {}
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ ...settings, installed: workerInstalled }))
              })
              return
            }

            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(
              JSON.stringify({
                captureText: settings.captureText,
                sound: settings.sound,
                destination: settings.destination,
                hotkey: settings.hotkey,
                installed: workerInstalled,
              }),
            )
          } catch (error) {
            log(`settings handler failed: ${error && error.message ? error.message : error}`)
            try {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error: 'settings-unavailable', ...settings, installed: workerInstalled }))
            } catch {}
          }
        },
      })
      log('route registered at /appshot/settings')
      return dispose
    } catch (error) {
      log(`settings route FAILED: ${error && error.message ? error.message : error}`)
      return () => {}
    }
  }, 'appshot: settings route')

  ctx.effect(
    () => () => {
      for (const res of sseClients) {
        try {
          res.end()
        } catch {}
      }
      sseClients.clear()
      imageCache.clear()
      hotkey?.dispose()
      disposeAccessibility?.()
      disposePngWorker?.()
      pending.length = 0
      log('disposed')
    },
    'appshot: release hotkey and workers',
  )
}
