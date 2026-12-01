import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appshotRequestRejection } from '../index.js'
import { buildAppshotEnvelope } from '../lib/appshot.js'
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
