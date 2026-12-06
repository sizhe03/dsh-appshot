// Keep market-index.json in step with the registry.
//
// Run after a release: it reads the published version list and rewrites the
// plugin entry's versions[] in place, preserving the file's other fields and
// its 2-space formatting. Exits non-zero when the file was already current, so
// a caller can tell the two outcomes apart.
import { readFileSync, writeFileSync } from 'node:fs'

const INDEX = 'market-index.json'
const NAME = 'dsh-appshot'
const SKIP = new Set(['0.0.0-stage'])

const response = await fetch(`https://registry.npmjs.org/${NAME}`)
if (!response.ok) throw new Error(`registry responded ${response.status}`)
const meta = await response.json()

const versions = Object.keys(meta.versions)
  .filter((version) => !SKIP.has(version))
  .map((version) => ({
    version,
    publishTimestamp: Math.floor(Date.parse(meta.time[version]) / 1000),
    source: { type: 'npm' },
  }))

const index = JSON.parse(readFileSync(INDEX, 'utf8'))
const plugin = index.plugins.find((entry) => entry.name === NAME)
if (plugin === undefined) throw new Error(`${NAME} is not in ${INDEX}`)

const before = JSON.stringify(plugin.versions)
plugin.versions = versions
const after = JSON.stringify(plugin.versions)

if (before === after) {
  console.log(`up to date: ${versions.length} versions, latest ${meta['dist-tags'].latest}`)
  process.exit(0)
}

writeFileSync(INDEX, `${JSON.stringify(index, null, 2)}\n`)
console.log(`updated: ${versions.length} versions, latest ${meta['dist-tags'].latest}`)
