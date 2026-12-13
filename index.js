/**
 * Host half: own the hotkey, capture snapshots, and push them to the client.
 *
 * Performance architecture:
 * - Pre-warms both the resident C# UIA worker and the PNG worker thread on boot.
 * - Caches GetAsyncKeyState FFI binding once instead of re-binding per keypress.
 * - Pushes completed snapshots immediately via SSE (/appshot/events) and serves
 *   raw binary PNGs to the receiving client. Keeps /appshot/pending as a
 *   fallback for clients whose event stream is disconnected.
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { readSettings, settingsPatch, writeSettings } from './lib/settings.js'

const MAX_PENDING = 8
const MAX_IMAGE_CACHE = 16

const LOG_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'appshot')
const LOG_FILE = join(LOG_DIR, 'appshot.log')
const SETTINGS_FILE = join(LOG_DIR, 'settings.json')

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
export const inject = ['connection', 'webServer']

export function appshotRequestRejection(connection, req, peer) {
  const address = req.socket?.remoteAddress ?? ''
  if (address !== '::1' && !address.startsWith('127.') && !address.startsWith('::ffff:127.')) {
    return 403
  }
  // DSH 0.3+ authorizes WebServer routes before calling handler(req, res, peer).
  // When an admitted Peer is supplied, verify owner role directly; otherwise
  // fall back to connection.admit(req) for DSH 0.2.x and direct callers.
  if (peer !== undefined) {
    return peer?.principal?.kind === 'owner' ? undefined : 403
  }
  const admission = connection.admit(req)
  if ('rejection' in admission) return admission.rejection
  return admission.peer.principal.kind === 'owner' ? undefined : 403
}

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

  let settings = readSettings(SETTINGS_FILE, config, log)

  /** Finished snapshots awaiting collection when no SSE client is attached. */
  const pending = []

  /** Recent PNGs and the client each was delivered to. */
  const imageCache = new Map()

  /** Connected local client streams; the first live stream receives native captures. */
  const sseClients = new Map()

  let busy = false
  let disposed = false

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
  function buildPayload(item) {
    return {
      id: item.id,
      name: item.name,
      text: item.text ?? '',
      windowTitle: item.windowTitle,
      application: item.application ?? null,
      width: item.width,
      height: item.height,
      method: item.method,
      axNodes: item.axNodes,
      textStatus: item.textStatus,
      elapsedMs: item.elapsedMs,
      destination: item.destination ?? settings.destination,
      capturedAt: item.capturedAt,
      imageUrl: '/appshot/image',
    }
  }

  /** Send the metadata to one live client (newest first) and grant that client access to the PNG. */
  function broadcastSnapshot(item) {
    const clients = Array.from(sseClients.entries()).reverse()
    for (const [clientId, res] of clients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(clientId)
        continue
      }
      try {
        res.write(`event: appshot\ndata: ${JSON.stringify(buildPayload(item))}\n\n`)
        cacheImage(item, clientId)
        return true
      } catch {
        sseClients.delete(clientId)
      }
    }
    return false
  }

  function cacheImage(item, clientId) {
    imageCache.set(item.id, { png: item.png, clientId })
    while (imageCache.size > MAX_IMAGE_CACHE) {
      const oldest = imageCache.keys().next().value
      imageCache.delete(oldest)
    }
  }

  function onTrigger() {
    if (busy || disposed) return
    if (settings.hotkey === 'none') return
    busy = true
    const capturedAt = Date.now()
    const { captureText, destination, sound } = settings
    void (async () => {
      try {
        const hwnd = GetForegroundWindow()

        let releaseCapture
        const captureDone = new Promise((resolve) => { releaseCapture = resolve })

        const raisePromise =
          raiseWindowFn && findDshWindow
            ? (async () => {
                try {
                  const dsh = findDshWindow()
                  if (!dsh) return false
                  await waitForKeyRelease()
                  // Most targets, especially Chromium, need to stay in the
                  // foreground until their accessibility text has been read.
                  await captureDone
                  const result = raiseWindowFn(dsh)
                  log(`raised dsh raised=${result.raised} wasMinimised=${result.wasMinimised}`)
                  if (!result.raised) {
                    await new Promise((resolve) => setTimeout(resolve, 80))
                    const retry = raiseWindowFn(dsh)
                    log(`raise retry raised=${retry.raised}`)
                    return retry.raised
                  }
                  return true
                } catch (error) {
                  log(`raise failed: ${error && error.message ? error.message : error}`)
                  return false
                }
              })()
            : null

        const shot = await takeAppshot(hwnd, {
          captureText,
          onCapture: sound ? playShutter : undefined,
          moveToBackground: raisePromise && (() => {
            releaseCapture()
            return raisePromise
          }),
        }).finally(releaseCapture)
        if (!shot) {
          log('capture produced no snapshot')
          await raisePromise
          return
        }

        const item = {
          id: crypto.randomUUID(),
          ...shot,
          destination,
          capturedAt,
        }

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
        }, 250).unref?.()
      }
    })()
  }

  function registerRoute(path, handler) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      handler(req, res, peer) {
        const rejection = appshotRequestRejection(ctx.connection, req, peer)
        if (rejection) {
          res.writeHead(rejection, { 'cache-control': 'no-store' })
          res.end()
          return
        }
        return handler(req, res)
      },
    }), `appshot: ${path}`)
  }

  function requestClientId(req, url) {
    const value = req.headers['x-appshot-client'] ?? url?.searchParams.get('client')
    return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)
      ? value
      : null
  }

  function reject(res, status) {
    res.writeHead(status, { 'cache-control': 'no-store' })
    res.end()
  }

  for (const [file, contentType] of [['demo.mp4', 'video/mp4'], ['demo-cover.webp', 'image/webp']]) {
    const assetUrl = new URL(`./assets/${file}`, import.meta.url)
    let assetRead
    registerRoute(`/appshot/${file}`, async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return reject(res, 405)
      let media
      try {
        // Both simultaneous requests and later seeks can reuse the same bytes.
        media = await (assetRead ??= readFile(assetUrl))
      } catch (error) {
        assetRead = undefined
        log(`demo asset read failed for ${file}: ${error.code ?? 'unknown error'}`)
        return reject(res, error.code === 'ENOENT' ? 404 : 500)
      }
      const headers = {
        'content-type': contentType,
        'content-length': media.length,
        'cache-control': 'private, no-cache',
        'accept-ranges': 'bytes',
      }
      let body = media
      let status = 200
      if (req.headers.range) {
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range)
        const start = range?.[1] ? Number(range[1]) : Math.max(0, media.length - Number(range?.[2]))
        const end = range?.[1] && range[2] ? Math.min(Number(range[2]), media.length - 1) : media.length - 1
        if (!range || !(start <= end) || (!range[1] && !range[2])) {
          res.writeHead(416, { 'content-range': `bytes */${media.length}`, 'cache-control': 'no-store' })
          res.end()
          return
        }
        status = 206
        body = media.subarray(start, end + 1)
        headers['content-range'] = `bytes ${start}-${end}/${media.length}`
        headers['content-length'] = body.length
      }
      res.writeHead(status, headers)
      res.end(req.method === 'HEAD' ? undefined : body)
    })
  }

  registerRoute('/appshot/events', (req, res) => {
    if (req.method !== 'GET') return reject(res, 405)
    const clientId = requestClientId(req, new URL(req.url ?? '/', 'http://localhost'))
    if (!clientId) return reject(res, 400)

    sseClients.get(clientId)?.end()
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    res.write(': connected\n\n')
    sseClients.set(clientId, res)

    while (pending.length > 0 && broadcastSnapshot(pending[0])) pending.shift()

    const cleanup = () => {
      clearInterval(keepAlive)
      if (sseClients.get(clientId) === res) sseClients.delete(clientId)
    }
    const keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup()
        return
      }
      try {
        res.write(': ping\n\n')
      } catch {
        cleanup()
      }
    }, 25000)
    keepAlive.unref?.()
    res.on('close', cleanup)
    res.on('error', cleanup)
  })

  registerRoute('/appshot/image', (req, res) => {
    if (req.method !== 'GET') return reject(res, 405)
    const clientId = requestClientId(req)
    const image = imageCache.get(req.headers['x-appshot-id'])
    if (!clientId || image?.clientId !== clientId) return reject(res, 404)
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(image.png.length),
      'cache-control': 'no-store',
    })
    res.end(image.png)
  })

  registerRoute('/appshot/pending', (req, res) => {
    if (req.method !== 'GET') return reject(res, 405)
    const clientId = requestClientId(req)
    if (!clientId) return reject(res, 400)
    if (sseClients.size > 0 || pending.length === 0) return reject(res, 204)
    const item = pending.shift()
    cacheImage(item, clientId)
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(buildPayload(item)))
  })

  registerRoute('/appshot/settings', async (req, res) => {
    if (req.method === 'POST') {
      let size = 0
      const chunks = []
      for await (const chunk of req) {
        size += chunk.length
        if (size <= 4096) chunks.push(chunk)
      }
      if (size > 4096) return reject(res, 413)
      let patch
      try {
        patch = settingsPatch(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        return reject(res, 400)
      }
      if (Object.keys(patch).length === 0) return reject(res, 400)
      try {
        const next = { ...settings, ...patch }
        writeSettings(SETTINGS_FILE, next)
        settings = next
      } catch (error) {
        log(`settings write failed: ${error.message}`)
        return reject(res, 500)
      }
    } else if (req.method !== 'GET') {
      return reject(res, 405)
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify({ ...settings, installed: workerInstalled }))
  })

  ctx.effect(
    () => () => {
      disposed = true
      for (const res of sseClients.values()) {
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
