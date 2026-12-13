/**
 * Fast zero-dependency PNG encoder using Node's built-in zlib + native crc32.
 *
 * Optimised for interactive screenshot latency:
 * - Uses zlib level 1 (3-5x faster than default level 6 on desktop captures).
 * - Uses Node 22's native C++ zlib.crc32 when available.
 * - Uses Buffer.allocUnsafe for scanline buffers that are fully overwritten.
 * - Exposes encodePngAsync() backed by a resident Worker thread so the Host
 *   event loop (window raise, UIA replies, HTTP/SSE) is never blocked.
 */
import zlib from 'node:zlib'
import { Worker } from 'node:worker_threads'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const IEND_CHUNK = Buffer.from([
  0x00, 0x00, 0x00, 0x00,
  0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
])
const TYPE_IHDR = Buffer.from('IHDR', 'ascii')
const TYPE_IDAT = Buffer.from('IDAT', 'ascii')

const hasNativeCrc32 = typeof zlib.crc32 === 'function'

/** Fallback CRC-32 table for Node builds without zlib.crc32. */
const CRC_TABLE = hasNativeCrc32
  ? null
  : (() => {
      const table = new Int32Array(256)
      for (let n = 0; n < 256; n++) {
        let c = n
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        table[n] = c
      }
      return table
    })()

/**
 * Compute unsigned CRC-32 over typeBuf followed by data without concatenating.
 * @param {Buffer} typeBuf - 4-byte ASCII chunk type.
 * @param {Buffer} data - chunk payload.
 * @returns {number} unsigned CRC-32.
 */
function chunkCrc32(typeBuf, data) {
  if (hasNativeCrc32) {
    return zlib.crc32(data, zlib.crc32(typeBuf)) >>> 0
  }
  let c = 0xffffffff
  for (let i = 0; i < typeBuf.length; i++) c = CRC_TABLE[(c ^ typeBuf[i]) & 0xff] ^ (c >>> 8)
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * Build one PNG chunk without double-copying payload for CRC.
 * @param {Buffer} typeBuf - four ASCII bytes.
 * @param {Buffer} data - chunk payload.
 * @returns {Buffer} length + type + data + crc.
 */
function buildChunk(typeBuf, data) {
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBuf.copy(out, 4)
  data.copy(out, 8)
  out.writeUInt32BE(chunkCrc32(typeBuf, data), 8 + data.length)
  return out
}

/**
 * Convert top-down BGRA pixels into filter-0 RGB scanlines.
 * @param {Buffer} bgra - width*height*4 bytes.
 * @param {number} width - pixel width.
 * @param {number} height - pixel height.
 * @returns {Buffer} raw PNG scanline buffer.
 */
function bgraToRgbScanlines(bgra, width, height) {
  if (bgra.length < width * height * 4) {
    throw new Error(`pixel buffer too small: ${bgra.length} < ${width * height * 4}`)
  }

  const stride = width * 3 + 1
  const raw = Buffer.allocUnsafe(stride * height)
  let src = 0
  let dst = 0

  for (let y = 0; y < height; y++) {
    raw[dst++] = 0 // filter = None
    const rowEnd = src + width * 4
    while (src < rowEnd) {
      raw[dst++] = bgra[src + 2]
      raw[dst++] = bgra[src + 1]
      raw[dst++] = bgra[src]
      src += 4
    }
  }
  return raw
}

/**
 * Assemble the final PNG file from already-compressed IDAT bytes.
 * @param {number} width - pixel width.
 * @param {number} height - pixel height.
 * @param {Buffer} idat - deflated scanline payload.
 * @returns {Buffer} complete PNG file.
 */
function assemblePng(width, height, idat) {
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type: truecolour (RGB)
  ihdr[10] = 0 // deflate
  ihdr[11] = 0 // adaptive filtering
  ihdr[12] = 0 // no interlace

  return Buffer.concat([
    SIGNATURE,
    buildChunk(TYPE_IHDR, ihdr),
    buildChunk(TYPE_IDAT, idat),
    IEND_CHUNK,
  ])
}

/**
 * Synchronously encode top-down BGRA pixels as an RGB PNG (fast level 1).
 *
 * @param {Buffer} bgra - width*height*4 bytes, top-down rows.
 * @param {number} width - pixel width.
 * @param {number} height - pixel height.
 * @returns {Buffer} complete PNG file.
 */
export function encodePng(bgra, width, height) {
  const raw = bgraToRgbScanlines(bgra, width, height)
  const idat = zlib.deflateSync(raw, { level: 1 })
  return assemblePng(width, height, idat)
}

let pngWorker = null
let pngWorkerFailed = false
let nextJobId = 1
const pendingJobs = new Map()

function ensurePngWorker() {
  if (pngWorkerFailed) return null
  if (pngWorker) return pngWorker
  try {
    const worker = new Worker(new URL('./png-worker.js', import.meta.url), { execArgv: [] })
    worker.unref?.()
    worker.on('message', (msg) => {
      const job = pendingJobs.get(msg.id)
      if (!job) return
      pendingJobs.delete(msg.id)
      if (msg.ok) {
        job.resolve(Buffer.from(msg.png.buffer, msg.png.byteOffset, msg.png.byteLength))
      } else {
        job.reject(new Error(msg.error || 'png worker failed'))
      }
    })
    worker.on('error', () => {
      pngWorkerFailed = true
      pngWorker = null
      for (const [, job] of pendingJobs) job.reject(new Error('png worker error'))
      pendingJobs.clear()
    })
    worker.on('exit', () => {
      if (pngWorker === worker) pngWorker = null
      for (const [, job] of pendingJobs) job.reject(new Error('png worker exited'))
      pendingJobs.clear()
    })
    pngWorker = worker
    return worker
  } catch {
    pngWorkerFailed = true
    return null
  }
}

/** Pre-warm the PNG encoding worker thread at plugin startup. */
export function warmupPngWorker() {
  ensurePngWorker()
}

/** Stop the PNG worker thread on plugin dispose. */
export function disposePngWorker() {
  pngWorkerFailed = false
  if (!pngWorker) return
  const w = pngWorker
  pngWorker = null
  for (const [, job] of pendingJobs) job.reject(new Error('png worker disposed'))
  pendingJobs.clear()
  void w.terminate().catch(() => {})
}

/**
 * Encode BGRA pixels off the main thread so the Host event loop stays free.
 *
 * @param {Buffer} bgra - width*height*4 bytes, top-down rows.
 * @param {number} width - pixel width.
 * @param {number} height - pixel height.
 * @returns {Promise<Buffer>} complete PNG file.
 */
export function encodePngAsync(bgra, width, height) {
  const worker = ensurePngWorker()
  if (worker) {
    return new Promise((resolve, reject) => {
      const id = nextJobId++
      const timer = setTimeout(() => {
        if (pendingJobs.delete(id)) reject(new Error('png worker timeout'))
      }, 1500)
      pendingJobs.set(id, {
        resolve: (buf) => { clearTimeout(timer); resolve(buf) },
        reject: (err) => { clearTimeout(timer); reject(err) },
      })
      const view = new Uint8Array(bgra.buffer, bgra.byteOffset, bgra.byteLength)
      // Keep caller's buffer intact so fallbackAsyncDeflate remains valid if the worker dies.
      worker.postMessage({ id, bgra: view, width, height })
    }).catch(() => fallbackAsyncDeflate(bgra, width, height))
  }
  return fallbackAsyncDeflate(bgra, width, height)
}

function fallbackAsyncDeflate(bgra, width, height) {
  const raw = bgraToRgbScanlines(bgra, width, height)
  return new Promise((resolve, reject) => {
    zlib.deflate(raw, { level: 1 }, (err, idat) => {
      if (err) reject(err)
      else resolve(assemblePng(width, height, idat))
    })
  })
}
