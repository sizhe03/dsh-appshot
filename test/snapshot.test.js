import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'
import { test } from 'node:test'

test('snapshot uses a background MSAA supplement only for incomplete KuGou captures', {
  skip: typeof nodeModule.registerHooks !== 'function',
}, async (t) => {
  const url = new URL('../lib/snapshot.js?test=background-msaa', import.meta.url).href
  const stub = 'const fixture = globalThis.appshotSnapshotFixture;'
  const sources = {
    './capture.js': `${stub}
      export const windowAlive = () => fixture.alive;
      export const windowMinimised = () => false;
      export const windowTitle = () => 'Fixture';
      export const captureWindow = () => { fixture.trace.push('image'); return { width: 2, height: 2 }; };
    `,
    './window.js': `${stub}
      export const applicationOf = () => ({ name: fixture.app });
      export const classOf = () => fixture.windowClass;
    `,
    './png.js': 'export const encodePngAsync = async () => Buffer.from("fixture png");',
    './uia.js': `${stub}
      export async function accessibilityTree() {
        fixture.trace.push('uia');
        return fixture.primary;
      }
      export function prepareBackgroundMsaa() {
        fixture.trace.push('prepare');
        return async () => {
          fixture.trace.push('msaa');
          if (fixture.supplement instanceof Error) throw fixture.supplement;
          return fixture.supplement;
        };
      }
    `,
  }
  const hooks = nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url && Object.hasOwn(sources, specifier)) {
        return {
          url: 'data:text/javascript;base64,' + Buffer.from(sources[specifier]).toString('base64'),
          shortCircuit: true,
        }
      }
      return next(specifier, context)
    },
  })
  t.after(() => {
    hooks.deregister()
    delete globalThis.appshotSnapshotFixture
  })
  const primary = { text: 'Search control', nodes: 18, truncated: true, engine: 'uia' }
  const supplement = { text: 'Playlist\nPause', nodes: 33, truncated: false, engine: 'msaa' }
  const fixture = globalThis.appshotSnapshotFixture = {}
  const { takeAppshot } = await import(url)

  async function capture(overrides = {}, options = {}) {
    Object.assign(fixture, {
      app: 'KuGou', windowClass: 'kugou_ui', alive: true, primary,
      supplement, raised: true, trace: [], ...overrides,
    })
    return takeAppshot(123, {
      moveToBackground: async () => {
        fixture.trace.push('background')
        return fixture.raised
      },
      ...options,
    })
  }

  await t.test('preserves the image and foreground result before supplementing from the background', async () => {
    const shot = await capture()
    assert.deepEqual(fixture.trace, ['uia', 'image', 'prepare', 'background', 'msaa'])
    assert.match(shot.text, /Search control[\s\S]*Additional MSAA text[\s\S]*Playlist\nPause/)
    assert.equal(shot.textStatus, 'partial')
    assert.equal(shot.axEngine, 'uia+msaa')
    assert.equal(shot.png.toString(), 'fixture png')
  })

  await t.test('plays capture feedback only after the window pixels are available', async () => {
    const options = { onCapture: () => fixture.trace.push('shutter') }
    await capture({}, options)
    assert.deepEqual(fixture.trace, ['uia', 'image', 'shutter', 'prepare', 'background', 'msaa'])

    const missing = await capture({ alive: false }, options)
    assert.equal(missing, null)
    assert.deepEqual(fixture.trace, [])
  })

  await t.test('retains the foreground result if the supplemental probe fails or DSH cannot raise', async () => {
    for (const overrides of [
      { supplement: new Error('MSAA provider failed') },
      { supplement: { text: '', nodes: 0 } },
      { raised: false },
    ]) {
      const shot = await capture(overrides)
      assert.match(shot.text, /Search control/)
      assert.doesNotMatch(shot.text, /Additional MSAA text/)
      assert.equal(shot.axEngine, 'uia')
    }
    assert.ok(!fixture.trace.includes('msaa'))
  })

  await t.test('keeps the screenshot after a foreground timeout and uses background text when available', async () => {
    const timedOut = { text: '', nodes: 0, available: false }
    const recovered = await capture({ primary: timedOut })
    assert.deepEqual(fixture.trace, ['uia', 'image', 'prepare', 'background', 'msaa'])
    assert.equal(recovered.png.toString(), 'fixture png')
    assert.equal(recovered.axEngine, 'msaa')
    assert.equal(recovered.axNodes, 33)

    const imageOnly = await capture({ primary: timedOut, supplement: timedOut })
    assert.equal(imageOnly.png.toString(), 'fixture png')
    assert.equal(imageOnly.textStatus, 'unavailable')
    assert.equal(imageOnly.axNodes, 0)
  })

  await t.test('keeps browser, Electron, Qt and native targets on the ordinary path', async () => {
    for (const [app, windowClass] of [
      ['chrome', 'Chrome_WidgetWin_1'],
      ['DeepSeek Harness', 'Chrome_WidgetWin_1'],
      ['Telegram', 'Qt6120QWindowIcon'],
      ['explorer', 'Shell_TrayWnd'],
      ['KuGou', 'another_window'],
    ]) {
      const shot = await capture({ app, windowClass })
      assert.deepEqual(fixture.trace, ['uia', 'image'])
      assert.equal(shot.axEngine, 'uia')
    }
  })

  await t.test('skips supplementation when text is off or the foreground read reports no truncation', async () => {
    const disabled = await capture({}, { captureText: false })
    assert.deepEqual(fixture.trace, ['image'])
    assert.equal(disabled.textStatus, 'disabled')
    const ordinary = await capture({ primary: { ...primary, truncated: false } })
    assert.ok(!fixture.trace.includes('msaa'))
    assert.equal(ordinary.textStatus, 'captured')
  })

})
