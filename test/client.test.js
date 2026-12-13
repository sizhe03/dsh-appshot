import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function startClient(t, {
  openWorkspace = async (_workspace, open) => open('new'),
  getImage = async () => new Blob(['mock image']),
  canInsertReferences,
} = {}) {
  const effects = new Map()
  const events = new Map()
  const listeners = new Map()
  const attachments = new Map()
  const references = new Map()
  const notices = []
  const opened = []
  const released = []
  let source, userTextRule, pollActivity, clock = 1000, selection = 'old', refuseReference = false, draftCreates = 0
  const read = (map, id) => {
    if (!map.has(id)) map.set(id, [])
    return map.get(id)
  }
  const ctx = {
    effect: (effect, name) => effects.set(name, effect),
    inputTriggers: { registerSource: (value) => { source = value } },
    uiConversation: { userText: { register: (rule) => { userTextRule = rule; return () => {} } } },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'workspace', sessionIds: ['old', 'new'] }] }) } },
    sessions: { scope: (id) => id && { id }, list: { getSnapshot: () => ({ byId: {} }) } },
    uiWorkspace: { openWorkspace: async (id, open) => {
      opened.push(id)
      await openWorkspace(id, open)
    } },
    conversation: {
      createDrafts: (_id, files) => {
        draftCreates++
        return files.map((file) => ({ id: file.name }))
      },
      releaseDraftAttachments: (drafts) => released.push(...drafts.map((draft) => draft.id)),
      input: { for: ({ id }) => ({
        ...(canInsertReferences ? { canInsertReferences } : {}),
        addAttachments: (ids) => { read(attachments, id).push(...ids); return true },
        removeAttachment: (attachment) => attachments.set(id, read(attachments, id).filter((item) => item !== attachment)),
        state: { getSnapshot: () => ({ draftRev: 11, occurrences: read(references, id) }) },
        insertReference: (ref, span) => {
          assert.equal(span.draftRev, 11)
          const entries = read(references, id)
          if (refuseReference) return false
          entries.push({ ...ref, occurrenceId: entries.length + 1 })
          return true
        },
        notify: (level, text) => notices.push({ id, level, text }),
      }) },
    },
  }
  runInNewContext(client, {
    window: {
      __ModuleLoader__: { load: ({ factory }) => factory(() => ({ createElement() {} })).apply(ctx) },
      localStorage: { getItem: () => JSON.stringify({ sessionId: selection }) },
      addEventListener: (name, listener) => listeners.set(name, listener),
      removeEventListener: (name) => listeners.delete(name),
    },
    document: { hasFocus: () => true },
    EventSource: class {
      addEventListener(name, listener) { events.set(name, listener) }
      close() {}
    },
    Date: class extends Date { static now() { return clock } },
    setInterval: (handler) => { pollActivity = handler },
    clearInterval() {},
    setTimeout, clearTimeout, AbortController, Blob, File,
    crypto: { randomUUID },
    fetch: async () => ({ ok: true, blob: getImage }),
  })
  effects.get('appshot: @ reference source')()
  effects.get('appshot: transcript rule')()
  t.after(effects.get('appshot: snapshot stream')())
  return {
    source, userTextRule, attachments, references, opened, notices, released,
    get draftCreates() { return draftCreates },
    capture(id, destination, extra = {}) {
      events.get('appshot')({ data: JSON.stringify({
        id, name: id + '.png', destination, capturedAt: clock,
        text: '<appshot app="sample">\n' + id + '\n</appshot>', ...extra,
      }) })
    },
    elapse(ms) { clock += ms; pollActivity() },
    type(key) { listeners.get('keydown')({ isTrusted: true, key }) },
    select(sessionId) { selection = sessionId; pollActivity() },
    rejectReference() { refuseReference = true },
  }
}

test('new captures wait for the actual session even while the previous draft is editable', async (t) => {
  let complete
  const app = startClient(t, {
    openWorkspace: (_workspace, open) => new Promise((resolve) => {
      complete = () => { open('new'); resolve() }
    }),
  })
  app.capture('wait-for-new', 'new')
  await nextTurn()
  assert.deepEqual(app.opened, ['workspace'])
  assert.equal(app.attachments.has('old'), false)
  complete()
  await nextTurn()
  assert.deepEqual(app.attachments.get('new'), ['wait-for-new.png'])
  assert.equal(app.references.get('new').length, 1)
})

test('a failed or superseded new session never falls back to the previous draft', async (t) => {
  const app = startClient(t, { openWorkspace: async () => {} })
  app.capture('superseded', 'new')
  await nextTurn()
  assert.equal(app.attachments.size, 0)
  assert.match(app.notices[0].text, /会话已切换/)
})

test('a session switch during image loading does not redirect a current capture', async (t) => {
  let complete
  const app = startClient(t, {
    getImage: () => new Promise((resolve) => { complete = resolve }),
  })
  app.capture('current-target', 'current')
  await nextTurn()
  app.select('new')
  complete(new Blob(['mock image']))
  await nextTurn()
  assert.deepEqual(app.attachments.get('old'), ['current-target.png'])
  assert.equal(app.attachments.has('new'), false)
})

test('the first window text survives later captures and codec recreation', async (t) => {
  const app = startClient(t)
  for (let i = 0; i < 14; i++) app.capture('capture-' + i, 'current')
  await nextTurn()
  const first = JSON.parse(JSON.stringify(app.references.get('old')[0]))
  const restarted = startClient(t)
  assert.match(await restarted.source.codec.serialize(first.ref), /capture-0/)
  await assert.rejects(restarted.source.codec.serialize('obsolete-id'), /重新抓取/)
  assert.equal((await app.source.candidates({ sessionId: 'new' }, { query: '' })).length, 0)
  assert.equal((await app.source.candidates({ sessionId: 'old' }, { query: '' })).length, 14)
})

test('automatic mode counts real activity and expires after idle time', async (t) => {
  const app = startClient(t)
  app.elapse(120_000)
  app.type('Control')
  app.capture('idle', 'automatic')
  await nextTurn()
  assert.deepEqual(app.attachments.get('new'), ['idle.png'])
  app.type('a')
  app.capture('active', 'automatic')
  await nextTurn()
  assert.deepEqual(app.attachments.get('old'), ['active.png'])
  assert.deepEqual(app.opened, ['workspace'])
})

test('a refused reference releases its screenshot and reports the failure', async (t) => {
  const app = startClient(t)
  app.rejectReference()
  app.capture('rejected', 'current')
  await nextTurn()
  assert.deepEqual(app.attachments.get('old'), [])
  assert.deepEqual(app.released, ['rejected.png'])
  assert.match(app.notices[0].text, /无法接收/)
  assert.deepEqual(app.opened, [])
})

test('partial text and screen fallback are visible before sending', async (t) => {
  const app = startClient(t)
  app.capture('partial', 'current', { textStatus: 'partial', method: 'screen' })
  app.capture('image-only', 'current', { textStatus: 'unavailable' })
  app.capture('screen-only-warning', 'current', { textStatus: 'captured', method: 'screen' })
  await nextTurn()
  assert.match(app.references.get('old')[0].label, /窗口文字不完整.*屏幕回退/)
  assert.match(app.references.get('old')[1].label, /仅截图/)
  assert.match(app.notices[0].text, /可能包含遮挡窗口/)
  assert.match(app.references.get('old')[2].label, /屏幕回退/)
  assert.match(app.notices[2].text, /可能包含遮挡窗口/)
})

test('ordinary snapshots keep coverage details out of the composer and in the prompt', async (t) => {
  const app = startClient(t)
  app.capture('legacy', 'current', {
    textStatus: 'complete',
    windowTitle: 'Blender',
    text: '<appshot app="Blender" text-status="complete">\nValue: text-status="complete"\n</appshot>',
  })
  app.capture('captured', 'current', {
    textStatus: 'captured',
    windowTitle: 'Blender',
    text: '<appshot app="Blender" text-status="captured" text-coverage="unknown">\nMenu bar\n</appshot>',
  })
  await nextTurn()
  const [legacy, captured] = app.references.get('old')
  assert.equal(legacy.label, 'Blender')
  assert.equal(captured.label, 'Blender')
  assert.deepEqual(app.notices, [])
  assert.equal(await app.source.codec.serialize(legacy.ref),
    '<appshot app="Blender" text-status="captured" text-coverage="unknown">\nValue: text-status="complete"\n</appshot>')
  assert.equal(await app.source.codec.serialize(captured.ref), captured.ref.slice('appshot:'.length))
})

test('escaped XML entities in envelope attributes decode cleanly and userText matches accurately', (t) => {
  const app = startClient(t)
  const envelope = '<appshot app="Q&amp;A" window-title="A &amp; &quot;B&quot; &lt;1&gt;">\nbody\n</appshot>'
  assert.equal(app.source.codec.clipboardText('appshot:' + envelope), '[应用快照 · A & "B" <1>]')
  assert.equal(app.userTextRule.match('plain chat message without envelopes', 0), undefined)
  const text = `prefix ${envelope} suffix`
  const match = app.userTextRule.match(text, 0)
  assert.equal(match.id, 'appshot')
  assert.equal(text.slice(match.start, match.end), envelope)
})

test('blocked composer via canInsertReferences refuses delivery before creating drafts', async (t) => {
  const app = startClient(t, { canInsertReferences: () => false })
  app.capture('blocked', 'current')
  await nextTurn()
  assert.equal(app.draftCreates, 0)
  assert.equal(app.attachments.size, 0)
  assert.match(app.notices[0].text, /无法接收/)
})
