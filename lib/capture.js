/**
 * Window capture through PrintWindow.
 *
 * PW_RENDERFULLCONTENT (0x2) is what makes this work on DWM-composited windows:
 * Chrome, Electron and other GPU-rendered apps return real pixels instead of a
 * black rectangle. It is only honoured from Windows 8.1 onward; the fallback
 * path below covers the cases where it still fails.
 */
import koffi from './ffi.js'

const user32 = koffi.load('user32.dll')
const gdi32 = koffi.load('gdi32.dll')
const dwmapi = koffi.load('dwmapi.dll')

const RECT = koffi.struct('RECT', {
  left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t',
})

export const GetForegroundWindow = user32.func('void* GetForegroundWindow()')
const GetWindowRect = user32.func('int GetWindowRect(void* hWnd, _Out_ RECT* lpRect)')
const SetThreadDpiAwarenessContext = user32.func('intptr_t SetThreadDpiAwarenessContext(intptr_t context)')
const DwmGetWindowAttribute = dwmapi.func('int DwmGetWindowAttribute(void* hWnd, uint32_t attribute, _Out_ RECT* rect, uint32_t size)')
const GetWindowTextW = user32.func('int GetWindowTextW(void* hWnd, _Out_ uint16_t* lpString, int nMaxCount)')
const IsWindow = user32.func('int IsWindow(void* hWnd)')
const IsIconic = user32.func('int IsIconic(void* hWnd)')
const GetDC = user32.func('void* GetDC(void* hWnd)')
const ReleaseDC = user32.func('int ReleaseDC(void* hWnd, void* hDC)')
const PrintWindow = user32.func('int PrintWindow(void* hwnd, void* hdcBlt, uint32_t nFlags)')

const CreateCompatibleDC = gdi32.func('void* CreateCompatibleDC(void* hdc)')
const CreateCompatibleBitmap = gdi32.func('void* CreateCompatibleBitmap(void* hdc, int cx, int cy)')
const SelectObject = gdi32.func('void* SelectObject(void* hdc, void* h)')
const GetDIBits = gdi32.func('int GetDIBits(void* hdc, void* hbm, uint32_t start, uint32_t cLines, void* lpvBits, _Inout_ void* lpbmi, uint32_t usage)')
const DeleteObject = gdi32.func('int DeleteObject(void* ho)')
const DeleteDC = gdi32.func('int DeleteDC(void* hdc)')
const BitBlt = gdi32.func('int BitBlt(void* hdcDest, int x, int y, int cx, int cy, void* hdcSrc, int x1, int y1, uint32_t rop)')

const PW_RENDERFULLCONTENT = 0x2
const SRCCOPY = 0x00cc0020
const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE = -3
const DWMWA_EXTENDED_FRAME_BOUNDS = 9

/** Reusable BITMAPINFO header buffer for 32-bit top-down DIBs. */
const dibHeader = Buffer.alloc(40 + 1024)
dibHeader.writeUInt32LE(40, 0)
dibHeader.writeUInt16LE(1, 12)
dibHeader.writeUInt16LE(32, 14)

/**
 * Read a window's title.
 * @param {unknown} hwnd - window handle from `GetForegroundWindow`.
 * @returns {string} UTF-16 title, empty when the window has none.
 */
export function windowTitle(hwnd) {
  const buf = new Uint16Array(512)
  const n = GetWindowTextW(hwnd, buf, 512)
  if (n <= 0) return ''
  return Buffer.from(buf.buffer, buf.byteOffset, n * 2).toString('utf16le')
}

/**
 * Whether a window handle still refers to a live window.
 * @param {unknown} hwnd - window handle.
 * @returns {boolean} true while the window exists.
 */
export function windowAlive(hwnd) {
  return IsWindow(hwnd) !== 0
}

/**
 * Whether a window is minimised.
 * @param {unknown} hwnd - window handle.
 * @returns {boolean} true when minimised.
 */
export function windowMinimised(hwnd) {
  return IsIconic(hwnd) !== 0
}

/**
 * Capture one window into a top-down BGRA buffer.
 *
 * @param {unknown} hwnd - window handle.
 * @param {object} [options] - capture options.
 * @param {boolean} [options.allowScreenFallback] - copy from the screen when
 *   PrintWindow yields a blank surface.
 * @returns {{width: number, height: number, pixels: Buffer, method: string, source: object}}
 * @throws {Error} when the window has no usable rect or both methods fail.
 */
export function captureWindow(hwnd, { allowScreenFallback = true } = {}) {
  // GetWindowRect can be DPI-virtualized. Match the physical coordinates
  // returned by DWM and restore the host thread's context before yielding.
  const previousDpi = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE)
  try {
    return captureWindowPixels(hwnd, allowScreenFallback, Boolean(previousDpi))
  } finally {
    if (previousDpi) SetThreadDpiAwarenessContext(previousDpi)
  }
}

function captureWindowPixels(hwnd, allowScreenFallback, physicalBounds) {
  const rect = {}
  if (!GetWindowRect(hwnd, rect)) throw new Error('GetWindowRect failed')

  const width = rect.right - rect.left
  const height = rect.bottom - rect.top
  if (width <= 0 || height <= 0) throw new Error(`window has no area: ${width}x${height}`)

  const frame = physicalBounds ? visibleFrame(hwnd, rect) : rect
  const frameWidth = frame.right - frame.left
  const frameHeight = frame.bottom - frame.top
  const offsetX = frame.left - rect.left
  const offsetY = frame.top - rect.top

  const screenDC = GetDC(null)
  if (!screenDC) throw new Error('GetDC failed')
  let memDC = null
  let bitmap = null
  let previous = null

  try {
    memDC = CreateCompatibleDC(screenDC)
    if (!memDC) throw new Error('CreateCompatibleDC failed')
    bitmap = CreateCompatibleBitmap(screenDC, width, height)
    if (!bitmap) throw new Error('CreateCompatibleBitmap failed')
    previous = SelectObject(memDC, bitmap)
    if (!previous) throw new Error('SelectObject failed')

    let method = 'printwindow'
    const ok = PrintWindow(hwnd, memDC, PW_RENDERFULLCONTENT)

    let pixels = cropPixels(readPixels(memDC, bitmap, width, height), width, offsetX, offsetY, frameWidth, frameHeight)

    if (!ok || looksBlank(pixels)) {
      if (!allowScreenFallback) throw new Error('PrintWindow produced no content')
      const copied = BitBlt(memDC, offsetX, offsetY, frameWidth, frameHeight, screenDC, frame.left, frame.top, SRCCOPY)
      if (!copied) throw new Error('screen fallback failed')
      method = 'screen'
      pixels = cropPixels(readPixels(memDC, bitmap, width, height), width, offsetX, offsetY, frameWidth, frameHeight)
    }

    return {
      width: frameWidth, height: frameHeight, pixels, method,
      source: { left: frame.left, top: frame.top, width: frameWidth, height: frameHeight },
    }
  } finally {
    if (memDC && previous) SelectObject(memDC, previous)
    if (bitmap) DeleteObject(bitmap)
    if (memDC) DeleteDC(memDC)
    ReleaseDC(null, screenDC)
  }
}

function visibleFrame(hwnd, rect) {
  const frame = {}
  if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, frame, 16) !== 0) return rect
  const left = Math.max(frame.left, rect.left)
  const top = Math.max(frame.top, rect.top)
  const right = Math.min(frame.right, rect.right)
  const bottom = Math.min(frame.bottom, rect.bottom)
  return right > left && bottom > top ? { left, top, right, bottom } : rect
}

function cropPixels(pixels, sourceWidth, left, top, width, height) {
  const stride = width * 4
  if (left === 0 && top === 0 && width === sourceWidth && pixels.length === stride * height) return pixels

  const cropped = Buffer.alloc(stride * height)
  for (let row = 0; row < height; row++) {
    const start = ((top + row) * sourceWidth + left) * 4
    pixels.copy(cropped, row * stride, start, start + stride)
  }
  return cropped
}

/**
 * Copy a device-context bitmap into a top-down 32-bit BGRA buffer.
 * Allocates an exact-sized, un-zeroed ArrayBuffer so the PNG worker can
 * transfer it with zero copy.
 */
function readPixels(memDC, bitmap, width, height) {
  dibHeader.writeInt32LE(width, 4)
  dibHeader.writeInt32LE(-height, 8) // negative height => top-down rows

  const byteLength = width * height * 4
  const pixels = Buffer.from(new ArrayBuffer(byteLength))
  const rows = GetDIBits(memDC, bitmap, 0, height, pixels, dibHeader, 0)
  if (rows === 0) throw new Error('GetDIBits returned no rows')
  return pixels
}

/**
 * Sample a buffer to decide whether it holds any visible content.
 * @param {Buffer} pixels - BGRA pixels.
 * @returns {boolean} true when essentially every sampled pixel is black.
 */
function looksBlank(pixels) {
  const step = 4 * 1013
  let sampled = 0
  let lit = 0
  for (let i = 0; i + 3 < pixels.length; i += step) {
    sampled++
    if (pixels[i] || pixels[i + 1] || pixels[i + 2]) lit++
  }
  return sampled > 0 && lit / sampled < 0.005
}
