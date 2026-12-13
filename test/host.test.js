import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appshotRequestRejection } from '../index.js'
import { appshotTextStatus, buildAppshotEnvelope } from '../lib/appshot.js'
import { readSettings, settingsPatch, writeSettings } from '../lib/settings.js'

test('saved Off and privacy preferences survive reload and later saves', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-appshot-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'settings.json')
  const config = { hotkey: 'ctrl-ctrl', captureText: true, destination: 'current' }
  const saved = { ...readSettings(file, config), hotkey: 'none', captureText: false }
  writeSettings(file, saved)
  assert.deepEqual(readSettings(file, config), saved)

  const reloaded = readSettings(file, config)
  writeSettings(file, { ...reloaded, ...settingsPatch({ destination: 'new', sound: false, hotkey: false }) })
  assert.deepEqual(readSettings(file, config), {
    hotkey: 'none', captureText: false, destination: 'new', sound: false,
  })
})

test('AppShot transport requires loopback and an authenticated owner', () => {
  const owner = { peer: { principal: { kind: 'owner' } } }
  const guest = { peer: { principal: { kind: 'guest' } } }
  const socket = (remoteAddress) => ({ socket: { remoteAddress } })
  assert.equal(appshotRequestRejection({ admit: () => owner }, socket('192.168.1.50')), 403)
  assert.equal(appshotRequestRejection({ admit: () => owner }, socket('2001:db8::1')), 403)
  assert.equal(appshotRequestRejection({ admit: () => ({ rejection: 401 }) }, socket('127.0.0.1')), 401)
  assert.equal(appshotRequestRejection({ admit: () => guest }, socket('::1')), 403)
  assert.equal(appshotRequestRejection({ admit: () => owner }, socket('::ffff:127.0.0.1')), undefined)

  // DSH 0.3+ passes an already-authorized Peer to WebServer route handlers.
  const unusedConnection = { admit: () => { throw new Error('should not re-admit') } }
  assert.equal(appshotRequestRejection(unusedConnection, socket('127.0.0.1'), owner.peer), undefined)
  assert.equal(appshotRequestRejection(unusedConnection, socket('127.0.0.1'), guest.peer), 403)
  assert.equal(appshotRequestRejection(unusedConnection, socket('192.168.1.50'), owner.peer), 403)
})

test('image-only and partial capture metadata can accompany the image', () => {
  const imageOnly = buildAppshotEnvelope({
    appName: 'sample', imageName: 'sample.png', axText: '', textStatus: 'disabled', method: 'screen',
  })
  assert.match(imageOnly, /text-status="disabled" capture-method="screen"/)
  assert.match(imageOnly, /image="sample.png"/)
  const partial = buildAppshotEnvelope({ appName: 'sample', axText: 'One node', textStatus: 'partial' })
  assert.match(partial, /text-status="partial"/)
  assert.match(partial, /One node/)
})

test('text received without a truncation flag makes no claim about window coverage', () => {
  for (const nodes of [6, 26, 600]) {
    const tree = { text: 'Title bar\nMenu bar', nodes, truncated: false }
    const textStatus = appshotTextStatus(true, tree)
    const envelope = buildAppshotEnvelope({ appName: 'sample', axText: tree.text, textStatus })
    assert.equal(textStatus, 'captured')
    assert.match(envelope, /text-status="captured" text-coverage="unknown"/)
    assert.match(envelope, /Title bar\nMenu bar/)
  }
  assert.equal(appshotTextStatus(true, { text: 'Title bar', truncated: true }), 'partial')
  assert.equal(appshotTextStatus(true, { text: '  ', truncated: true }), 'unavailable')
  assert.equal(appshotTextStatus(false, { text: 'Title bar', truncated: false }), 'disabled')
})
