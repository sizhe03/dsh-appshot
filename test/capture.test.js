import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'
import { test } from 'node:test'

test('window capture uses the visible frame in physical pixels and restores DPI context', {
  skip: typeof nodeModule.registerHooks !== 'function',
}, async (t) => {
  const url = new URL('../lib/capture.js?test=visible-frame', import.meta.url).href
  const input = globalThis.appshotCaptureFixture = { calls: [], dwmResult: 0 }
  const ffi = `
    const input = globalThis.appshotCaptureFixture;
    const handlers = {
      SetThreadDpiAwarenessContext: (context) => {
        input.calls.push(context);
        return 42;
      },
      GetWindowRect: (_hwnd, rect) => {
        Object.assign(rect, { left: -1, top: -1, right: 3, bottom: 2 });
        return 1;
      },
      DwmGetWindowAttribute: (_hwnd, _attribute, rect) => {
        Object.assign(rect, { left: 0, top: 0, right: 2, bottom: 2 });
        return input.dwmResult;
      },
      GetDIBits: (_dc, _bitmap, _start, height, pixels) => {
        for (let i = 0; i < pixels.length / 4; i++) pixels[i * 4] = i + 1;
        return height;
      },
    };
    export default {
      struct() {},
      load: () => ({ func: (signature) => handlers[/\\b(\\w+)\\(/.exec(signature)[1]] || (() => 1) }),
    };
  `
  const hooks = nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './ffi.js' && context.parentURL === url) {
        return { url: `data:text/javascript,${encodeURIComponent(ffi)}`, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
  t.after(() => {
    hooks.deregister()
    delete globalThis.appshotCaptureFixture
  })

  const { captureWindow } = await import(url)
  const cropped = captureWindow(5)
  assert.deepEqual(cropped.source, { left: 0, top: 0, width: 2, height: 2 })
  assert.deepEqual([...cropped.pixels.filter((_, i) => i % 4 === 0)], [6, 7, 10, 11])
  assert.deepEqual(input.calls, [-3, 42])

  input.dwmResult = -1
  const full = captureWindow(5)
  assert.deepEqual(full.source, { left: -1, top: -1, width: 4, height: 3 })
  assert.deepEqual(input.calls, [-3, 42, -3, 42])
})
