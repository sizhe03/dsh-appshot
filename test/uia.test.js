import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { UiaWorker } from '../lib/uia.js'

test('UIA worker recovers queued captures and cancels pending startup on disposal', async (t) => {
  const children = []
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.requests = []
    child.stdin = { write: (line) => child.requests.push(line.trim()), end() {} }
    child.kill = () => { child.killed = true }
    children.push(child)
    return child
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })

  await t.test('drains the old queue as soon as the replacement worker is ready', { timeout: 2000 }, async (t) => {
    const worker = new UiaWorker({ requestTimeoutMs: 30 })
    t.after(() => worker.dispose())
    const hung = worker.extract(101)
    const next = worker.extract(202)
    children[0].stdout.write('READY\n')
    assert.equal((await hung).available, false)
    assert.deepEqual(children[0].requests, ['101'])
    assert.equal(children[0].killed, true)
    children[1].stdout.write('READY\n')
    assert.deepEqual(children[1].requests, ['202'])
    children[1].stdout.write('{"ok":true,"text":"next window"}\n')
    assert.equal((await next).text, 'next window')
  })

  await t.test('settles an extract when disposed before startup finishes', { timeout: 2000 }, async () => {
    const worker = new UiaWorker()
    const pending = worker.extract(303)
    worker.dispose()
    assert.equal((await pending).available, false)
    assert.deepEqual(children[2].requests, ['QUIT'])
  })

  await t.test('preserves sign-extended window handles for both worker modes', async (t) => {
    const worker = new UiaWorker()
    t.after(() => worker.dispose())
    const hwnd = BigInt.asUintN(64, -501480948n)
    const normal = worker.extract(hwnd)
    const background = worker.extract(hwnd, { backgroundMsaaOnly: true })
    const child = children.at(-1)
    child.stdout.write('READY\n')
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(child.requests, ['-501480948'])
    child.stdout.write('{"ok":true,"text":"normal"}\n')
    assert.deepEqual(child.requests, ['-501480948', 'MSAA -501480948'])
    child.stdout.write('{"ok":true,"text":"background"}\n')
    assert.equal((await normal).text, 'normal')
    assert.equal((await background).text, 'background')
  })

  await t.test('kills hung worker child process on startup timeout', { timeout: 2000 }, async () => {
    const worker = new UiaWorker({ startupTimeoutMs: 25 })
    const result = await worker.extract(404)
    assert.equal(result.available, false)
    assert.equal(children.at(-1).killed, true)
  })
})

test('PowerShell worker accepts either decimal representation of a window handle', {
  skip: process.platform !== 'win32',
}, () => {
  // -1 is a Win32 z-order constant, not a live application window.
  const signed = -1n
  const unsigned = BigInt.asUintN(64, signed)
  const worker = childProcess.spawnSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', fileURLToPath(new URL('../lib/uia-worker.ps1', import.meta.url)),
  ], {
    input: `${unsigned + 1n}\n${signed}\n${unsigned}\nMSAA ${signed}\nMSAA ${unsigned}\nQUIT\n`,
    encoding: 'utf8',
    timeout: 7000,
    windowsHide: true,
  })
  assert.ifError(worker.error)
  assert.equal(worker.status, 0, worker.stderr)
  const [ready, ...lines] = worker.stdout.trim().split(/\r?\n/u)
  assert.equal(ready, 'READY')
  const replies = lines.map(line => JSON.parse(line))
  assert.deepEqual(replies[0], { ok: false, error: 'invalid window handle' })
  function comparable({ ms, ...reply }) { return reply }
  assert.deepEqual(comparable(replies[1]), comparable(replies[2]))
  assert.deepEqual(comparable(replies[3]), comparable(replies[4]))
})
