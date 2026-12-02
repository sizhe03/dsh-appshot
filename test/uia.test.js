import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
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
})
