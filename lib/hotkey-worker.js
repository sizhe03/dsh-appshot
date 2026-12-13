/**
 * Hotkey worker: owns the global keyboard hook on its own thread.
 *
 * Why a worker thread at all: `WH_KEYBOARD_LL` is scoped to the thread that
 * installs it, and Windows delivers its callbacks through that thread's message
 * queue. The Electron host process runs a Node event loop, not a Win32 message
 * loop, so a hook installed there installs successfully and then never fires.
 *
 * Measured inside the DSH desktop host:
 *   branch      thread installed   callbacks received
 *   host main   27788              none
 *   worker      56104              every key
 *
 * The worker also isolates the hook from the host's event loop: a fault here
 * cannot stall the composer.
 */
import { parentPort, workerData } from 'node:worker_threads'
import koffi from './ffi.js'

const user32 = koffi.load('user32.dll')
const kernel32 = koffi.load('kernel32.dll')

const WH_KEYBOARD_LL = 13
const WM_KEYDOWN = 256
const WM_KEYUP = 257
const WM_SYSKEYDOWN = 260
const WM_SYSKEYUP = 261

const VK_LEFT_CONTROL = 0xa2
const VK_RIGHT_CONTROL = 0xa3

const KBDLLHOOKSTRUCT = koffi.struct('KBDLLHOOKSTRUCT_W', {
  vkCode: 'uint32_t',
  scanCode: 'uint32_t',
  flags: 'uint32_t',
  time: 'uint32_t',
  dwExtraInfo: 'uint64_t',
})

const SetWindowsHookExW = user32.func('void* SetWindowsHookExW(int idHook, void* lpfn, void* hmod, uint32_t dwThreadId)')
const CallNextHookEx = user32.func('intptr_t CallNextHookEx(void* hhk, int nCode, uintptr_t wParam, intptr_t lParam)')
const UnhookWindowsHookEx = user32.func('int UnhookWindowsHookEx(void* hhk)')
const PeekMessageW = user32.func('int PeekMessageW(void* lpMsg, void* hWnd, uint32_t min, uint32_t max, uint32_t remove)')
const GetAsyncKeyState = user32.func('int16_t GetAsyncKeyState(int vKey)')
const GetModuleHandleW = kernel32.func('void* GetModuleHandleW(str16 lpModuleName)')

const held = new Set()
let lastTrigger = 0
const cooldownMs =
  typeof workerData?.cooldownMs === 'number' && Number.isFinite(workerData.cooldownMs) && workerData.cooldownMs >= 0
    ? workerData.cooldownMs
    : 700

/**
 * Send one message to the host.
 * @param {object} message - payload.
 */
function post(message) {
  parentPort?.postMessage(message)
}

const proto = koffi.proto('intptr_t HotkeyProc(int nCode, uintptr_t wParam, intptr_t lParam)')

const callback = koffi.register((nCode, wParam, lParam) => {
  try {
    if (nCode === 0) {
      const info = koffi.decode(lParam, KBDLLHOOKSTRUCT)
      const vk = Number(info.vkCode)

      if (vk === VK_LEFT_CONTROL || vk === VK_RIGHT_CONTROL) {
        const message = Number(wParam)
        const isDown = message === WM_KEYDOWN || message === WM_SYSKEYDOWN
        const isUp = message === WM_KEYUP || message === WM_SYSKEYUP

        if (isDown) {
          const wasHeld = held.has(vk)
          held.add(vk)
          const other = vk === VK_LEFT_CONTROL ? VK_RIGHT_CONTROL : VK_LEFT_CONTROL
          if (!wasHeld && held.has(other)) {
            // Confirm the partner Ctrl key is still physically held; a missed
            // key-up across UAC or lock screen would otherwise leave `held` stuck.
            if ((GetAsyncKeyState(other) & 0x8000) === 0) {
              held.delete(other)
            } else {
              const now = Date.now()
              if (now - lastTrigger > cooldownMs) {
                lastTrigger = now
                post({ type: 'trigger' })
              }
            }
          }
        } else if (isUp) {
          held.delete(vk)
        }
      }
    }
  } catch {
    // A throw here would unwind into the system hook chain.
  }
  return CallNextHookEx(null, nCode, wParam, lParam)
}, koffi.pointer(proto))

const hook = SetWindowsHookExW(WH_KEYBOARD_LL, callback, GetModuleHandleW(null), 0)
const installed = hook != null && hook !== 0
post({ type: 'ready', installed })

if (installed) {
  // Windows queues low-level hook callbacks into this thread's message queue,
  // and they are only dispatched while that queue is being drained. Without
  // this pump the hook installs successfully and then stays silent — measured
  // both ways in the same worker: 0 callbacks without it, every key with it.
  //
  // PeekMessage with PM_REMOVE (1) discards whatever arrives; nothing here
  // needs the messages themselves, only the dispatch they trigger.
  const MSG = Buffer.alloc(64)
  const pump = setInterval(() => {
    try {
      while (PeekMessageW(MSG, null, 0, 0, 1)) {
        // Draining is the point; the message content is irrelevant.
      }
    } catch {
      // A failed peek leaves the timer running for the next tick.
    }
  }, 4)
  // The pump must not by itself keep the host process alive.
  pump.unref?.()

  parentPort?.on('message', (message) => {
    if (message?.type === 'shutdown') {
      clearInterval(pump)
      try {
        UnhookWindowsHookEx(hook)
      } catch {
        // Already gone.
      }
      koffi.unregister(callback)
      process.exit(0)
    }
  })
} else {
  koffi.unregister(callback)
}
