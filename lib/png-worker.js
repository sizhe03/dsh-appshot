/**
 * Dedicated worker thread for off-main-thread PNG encoding.
 *
 * Keeps BGRA->RGB conversion, CRC-32, and zlib compression completely off the
 * Host event loop so window raising and UIA IPC never stall.
 */
import { parentPort } from 'node:worker_threads'
import { encodePng } from './png.js'

parentPort?.on('message', (msg) => {
  if (!msg || typeof msg.id !== 'number') return
  try {
    const bgra = Buffer.from(msg.bgra.buffer, msg.bgra.byteOffset, msg.bgra.byteLength)
    const png = encodePng(bgra, msg.width, msg.height)
    // Transfer an exact-sized ArrayBuffer back to avoid extra copies.
    const out = new Uint8Array(png.buffer, png.byteOffset, png.byteLength)
    const exact = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength
      ? out
      : out.slice()
    parentPort.postMessage({ id: msg.id, ok: true, png: exact }, [exact.buffer])
  } catch (error) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      error: error && error.message ? String(error.message) : String(error),
    })
  }
})
