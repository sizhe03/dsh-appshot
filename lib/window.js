/**
 * Window presentation helpers: identify the owning application, find the DSH
 * window, and bring it forward.
 *
 * An appshot is captured while another app is in front, so the composer it
 * lands in is usually hidden. Without raising DSH the user sees a sound and
 * nothing else, which reads as a failure.
 */
import koffi from './ffi.js'

/**
 * Lowercase file name of the executable running this code.
 *
 * Used to tell the DSH window apart from a browser page that merely mentions
 * DSH in its title. `process.execPath` is the app binary for a packaged
 * Electron build, which is exactly what owns the window.
 */
const HOST_EXE_NAME = (() => {
  try {
    const base = String(process.execPath).split(/[\\/]/u).pop() || ''
    return base.replace(/\.exe$/iu, '').toLowerCase()
  } catch {
    return ''
  }
})()

const user32 = koffi.load('user32.dll')
const kernel32 = koffi.load('kernel32.dll')

const GetForegroundWindow = user32.func('void* GetForegroundWindow()')
const SetForegroundWindow = user32.func('int SetForegroundWindow(void* hWnd)')
const ShowWindow = user32.func('int ShowWindow(void* hWnd, int nCmdShow)')
const IsIconic = user32.func('int IsIconic(void* hWnd)')
const GetWindowRect = user32.func('int GetWindowRect(void* hWnd, _Out_ void* lpRect)')
const EnumWindows = user32.func('int EnumWindows(void* lpEnumFunc, intptr_t lParam)')
const GetWindowThreadProcessId = user32.func('uint32_t GetWindowThreadProcessId(void* hWnd, _Out_ uint32_t* lpdwProcessId)')
const IsWindowVisible = user32.func('int IsWindowVisible(void* hWnd)')
const GetWindowTextW = user32.func('int GetWindowTextW(void* hWnd, _Out_ uint16_t* lpString, int nMaxCount)')
const GetClassNameW = user32.func('int GetClassNameW(void* hWnd, _Out_ uint16_t* lpString, int nMaxCount)')
const FindWindowExW = user32.func('void* FindWindowExW(void* parent, void* after, str16 className, str16 title)')
const AttachThreadInput = user32.func('int AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, int fAttach)')
const BringWindowToTop = user32.func('int BringWindowToTop(void* hWnd)')
const GetCurrentThreadId = kernel32.func('uint32_t GetCurrentThreadId()')

const OpenProcess = kernel32.func('void* OpenProcess(uint32_t dwDesiredAccess, int bInheritHandle, uint32_t dwProcessId)')
const CloseHandle = kernel32.func('int CloseHandle(void* hObject)')
const QueryFullProcessImageNameW = kernel32.func(
  'int QueryFullProcessImageNameW(void* hProcess, uint32_t dwFlags, _Out_ uint16_t* lpExeName, _Inout_ uint32_t* lpdwSize)',
)

const SW_RESTORE = 9

/** PROCESS_QUERY_LIMITED_INFORMATION: enough to read the image path. */
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

/** Windows that belong to this process and can host the composer. */
const DSH_WINDOW_CLASSES = new Set([
  'Chrome_WidgetWin_1', // Electron host window
])

/**
 * Title suffix the DSH desktop window carries.
 *
 * This is the discriminator that actually works on a machine running several
 * Electron apps. Measured on the development machine: five visible
 * `Chrome_WidgetWin_1` windows at once — DSH, ChatGPT, WorkBuddy, Edge and
 * Gemini — so class name alone identifies nothing, and process id cannot be
 * used either because the visible window belongs to the Electron main process
 * while this helper runs in a child host process.
 */
const DSH_TITLE_SUFFIX = 'DeepSeek Harness'

/**
 * @param {unknown} hwnd - window handle.
 * @returns {string} UTF-16 window title, empty when none.
 */
function titleOf(hwnd) {
  const buf = new Uint16Array(512)
  const n = GetWindowTextW(hwnd, buf, 512)
  if (n <= 0) return ''
  return Buffer.from(buf.buffer, buf.byteOffset, n * 2).toString('utf16le')
}

/**
 * @param {unknown} hwnd - window handle.
 * @returns {string} window class name.
 */
function classOf(hwnd) {
  const buf = new Uint16Array(256)
  const n = GetClassNameW(hwnd, buf, 256)
  if (n <= 0) return ''
  return Buffer.from(buf.buffer, buf.byteOffset, n * 2).toString('utf16le')
}

/**
 * The application that owns a window.
 *
 * The window title is not an application name: a Chrome window titled
 * "ChatGPT - Google Chrome" is still Chrome. Packaged apps can draw their
 * content in a child window inside an ApplicationFrameHost frame.
 *
 * @param {unknown} hwnd - window handle.
 * @returns {{pid: number, exe: string|null, name: string|null}}
 *   process id, full executable path, and a display name without extension.
 */
export function applicationOf(hwnd) {
  const pid = [0]
  try {
    GetWindowThreadProcessId(hwnd, pid)
    if (classOf(hwnd) === 'ApplicationFrameWindow') {
      let child = null
      while ((child = FindWindowExW(hwnd, child, 'Windows.UI.Core.CoreWindow', null))) {
        if (!IsWindowVisible(child)) continue
        const contentPid = [0]
        GetWindowThreadProcessId(child, contentPid)
        if (contentPid[0] && contentPid[0] !== pid[0]) {
          const app = applicationForProcess(contentPid[0])
          if (app.name) return app
        }
      }
    }
  } catch {
    // Fall back to the frame's process if its content window closed.
  }
  return applicationForProcess(pid[0])
}

function applicationForProcess(pid) {
  const unidentified = { pid, exe: null, name: null }
  if (!pid) return unidentified
  let handle = null
  try {
    handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (!handle || handle === 0) return unidentified

    const size = [1024]
    const buf = new Uint16Array(1024)
    if (!QueryFullProcessImageNameW(handle, 0, buf, size)) {
      return unidentified
    }
    const exe = Buffer.from(buf.buffer, buf.byteOffset, size[0] * 2).toString('utf16le')
    const base = exe.split(/[\\/]/u).pop() ?? exe
    const name = base.replace(/\.exe$/iu, '')
    return { pid, exe, name: name || null }
  } catch {
    return unidentified
  } finally {
    if (handle && handle !== 0) {
      try {
        CloseHandle(handle)
      } catch {
        // Handle cleanup is best-effort.
      }
    }
  }
}

/**
 * Whether a window looks like the DSH desktop app.
 *
 * Class narrows it to Electron windows; the title identifies which one. Helper
 * and devtools windows share the class but not the title, so they fall out
 * here.
 *
 * @param {unknown} hwnd - window handle.
 * @returns {boolean} true for the DSH main window.
 */
function looksLikeDsh(hwnd) {
  if (IsWindowVisible(hwnd) === 0) return false
  if (!DSH_WINDOW_CLASSES.has(classOf(hwnd))) return false
  const title = titleOf(hwnd)
  if (title.length === 0) return false
  if (/devtools/i.test(title)) return false
  if (!title.includes(DSH_TITLE_SUFFIX)) return false

  // A title match alone is not enough.
  //
  // Any Chromium window showing a page about DSH carries the same words. One
  // measured on this machine:
  //   "<user>/<repo>: ... in DeepSeek Harness with your Muse account.
  //    ... - Google Chrome"
  // That window belongs to Chrome. Raising it looked exactly like "the hotkey
  // did nothing", because the page it belonged to was already in front.
  //
  // Require the owning process to be this executable.
  if (HOST_EXE_NAME) {
    const owner = applicationOf(hwnd)
    if (owner && owner.name && owner.name.toLowerCase() !== HOST_EXE_NAME) return false
  }

  return true
}

/**
 * Find the visible DSH window.
 *
 * Enumeration is used rather than a stored handle because the desktop app may
 * recreate its window without restarting the host process.
 *
 * The prototype is created once and cached: koffi rejects a second `proto()`
 * with the same type name, and this runs on every capture.
 *
 * @returns {unknown|null} the window handle, or null.
 */
export function findDshWindow() {
  const found = []

  if (!enumProto) {
    // A unique name keeps this independent of any other koffi user in the
    // process, including diagnostic scripts.
    enumProto = koffi.proto('int AppshotEnumProc(void* hwnd, intptr_t lParam)')
  }

  const callback = koffi.register((hwnd) => {
    try {
      if (looksLikeDsh(hwnd)) {
        found.push(hwnd)
        return 0 // stop at the first match
      }
    } catch {
      // Keep enumerating.
    }
    return 1
  }, koffi.pointer(enumProto))

  try {
    EnumWindows(callback, 0)
  } catch {
    return null
  } finally {
    try {
      koffi.unregister(callback)
    } catch {
      // Already released.
    }
  }

  return found[0] ?? null
}

/** Cached enumeration prototype; see {@link findDshWindow}. */
let enumProto = null

/**
 * Bring the DSH window to the front and restore it if minimised.
 *
 * `SetForegroundWindow` is refused unless the calling process owns the current
 * foreground window. A capture helper never does, so the call has to borrow
 * foreground rights first. The documented trick is to attach this thread's
 * input queue to the foreground thread's: while attached the two share input
 * state, and `SetForegroundWindow` is then permitted.
 *
 * Measured on Windows 11 without the attachment: `raised: false`. With it:
 * the window comes forward.
 *
 * @param {unknown} hwnd - DSH window handle.
 * @returns {{raised: boolean, wasMinimised: boolean}} what happened.
 */
export function raiseWindow(hwnd) {
  let wasMinimised = false
  try {
    wasMinimised = IsIconic(hwnd) !== 0
    // Only a minimised window needs ShowWindow. Calling SW_SHOW on a maximised
    // window silently downgrades it to its restored size, which would resize
    // the user's app as a side effect of taking a snapshot.
    if (wasMinimised) ShowWindow(hwnd, SW_RESTORE)
  } catch {
    // Window may have vanished; the attach attempt below still reports status.
  }

  const foreground = GetForegroundWindow()
  let attachedThisThread = 0
  let attachedForeThread = 0

  try {
    if (foreground) {
      const forePid = [0]
      const foreThread = GetWindowThreadProcessId(foreground, forePid)
      const thisThread = GetCurrentThreadId()
      if (foreThread && thisThread && foreThread !== thisThread) {
        if (AttachThreadInput(thisThread, foreThread, 1) !== 0) {
          attachedThisThread = thisThread
          attachedForeThread = foreThread
        }
      }
    }
  } catch {
    // Attachment is an optimisation, not a requirement.
  }

  let raised = false
  try {
    raised = SetForegroundWindow(hwnd) !== 0
    if (!raised) {
      // Second attempt now that input state is shared, if this window is the
      // one the user was plausibly interacting with.
      BringWindowToTop(hwnd)
      raised = SetForegroundWindow(hwnd) !== 0
    }
  } catch {
    raised = false
  } finally {
    if (attachedForeThread) {
      try {
        AttachThreadInput(attachedThisThread, attachedForeThread, 0)
      } catch {
        // Detaching is best-effort; the process exits or retries soon.
      }
    }
  }

  return { raised, wasMinimised }
}

/**
 * Read a window's screen rectangle.
 *
 * @param {unknown} hwnd - window handle.
 * @returns {{left: number, top: number, width: number, height: number}|null} bounds.
 */
export function windowBounds(hwnd) {
  const rect = Buffer.alloc(16)
  try {
    if (!GetWindowRect(hwnd, rect)) return null
    const left = rect.readInt32LE(0)
    const top = rect.readInt32LE(4)
    const right = rect.readInt32LE(8)
    const bottom = rect.readInt32LE(12)
    return { left, top, width: right - left, height: bottom - top }
  } catch {
    return null
  }
}

export { classOf, GetForegroundWindow, titleOf }
