import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const prefix = 'class Sandbox.'.repeat(6)
const firstId = prefix + 'First'
const secondId = prefix + 'Second "\\&<>\r\n😀'
const veryLongPrefix = 'a'.repeat(4100)
const tableHeader = '\n\nAutomationId table (ID-ref -> full ID):\n'

function input(ids, compact = true) {
  return { ids, nodes: ids.map((_id, i) => '  item ' + (i + 1)), compact }
}

function decode(result) {
  const [nodes, table] = result.split(tableHeader)
  const lookup = new Map(table.split('\n').map((line) => {
    const delimiter = line.indexOf(' = ')
    return [line.slice(0, delimiter), JSON.parse(line.slice(delimiter + 3))]
  }))
  const rows = nodes.split('\n')
  const ids = rows.map((line) => lookup.get(/ ID-ref: (\d+)$/.exec(line)?.[1]))
  return { lookup, rows, ids }
}

test('UIA worker compacts exact, repeated long IDs without changing other node text', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const small = input(['nav-bar', '', 'nav-bar', firstId])
  const mixed = input([firstId, secondId, firstId, secondId, 'Close', firstId, secondId])
  mixed.nodes[1] += ' Value: text ID-ref: 99'
  const differentAfter4096 = input(Array.from({ length: 120 }, (_value, i) => veryLongPrefix + i % 2))
  const uneconomical = input([veryLongPrefix, veryLongPrefix])
  const single = input([firstId, firstId, firstId])
  const cases = [small, mixed, differentAfter4096, uneconomical, single, { ...mixed, compact: false }]
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', fileURLToPath(new URL('./uia-ids.ps1', import.meta.url)),
    '-WorkerPath', fileURLToPath(new URL('../lib/uia-worker.ps1', import.meta.url)),
  ], {
    input: JSON.stringify(cases), encoding: 'utf8', windowsHide: true, timeout: 30_000,
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  const [smallTree, mixedTree, longTree, uneconomicalTree, singleTree, inlineTree] = JSON.parse(result.stdout)

  await t.test('keeps short and one-off IDs on their nodes', () => {
    assert.equal(smallTree, small.nodes.map((node, i) => [
      node + ' ID: nav-bar', node, node + ' ID: nav-bar', node + ' ID: ' + firstId.slice(0, 80) + '... [truncated]',
    ][i]).join('\n'))
  })

  await t.test('preserves node order and full distinct IDs with the same inline prefix', () => {
    const { lookup, rows, ids } = decode(mixedTree)
    assert.ok(mixedTree.length < inlineTree.length)
    assert.deepEqual([...lookup.values()], [firstId, secondId])
    assert.deepEqual(ids, mixed.ids.map((id) => id === 'Close' ? undefined : id))
    assert.deepEqual(rows.map((row) => row.replace(/ ID(?:-ref)?: (?:\d+|Close)$/, '')), mixed.nodes)
  })

  await t.test('compares the full ID even when differences are beyond the old cleanup limit', () => {
    assert.deepEqual(decode(longTree).ids, differentAfter4096.ids)
  })

  await t.test('skips a table that would make the output larger and resets numbering per snapshot', () => {
    assert.ok(!uneconomicalTree.includes(tableHeader))
    assert.deepEqual([...decode(singleTree).lookup], [['1', firstId]])
  })
})
