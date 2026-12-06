// Print one version's section from CHANGELOG.md, for a GitHub release body.
//
// Usage: node scripts/changelog-section.mjs 0.2.3 [--with-links]
//
// The section runs from its `## [x.y.z]` heading to the next `## [` heading.
// `--with-links` appends the npm package and full-changelog links, which is the
// shape the existing release pages use.
import { readFileSync } from 'node:fs'

const version = process.argv[2]
if (version === undefined) {
  console.error('usage: node scripts/changelog-section.mjs <version> [--with-links]')
  process.exit(2)
}
const withLinks = process.argv.includes('--with-links')

const lines = readFileSync('CHANGELOG.md', 'utf8').split(/\r?\n/)
const start = lines.findIndex((line) => line.startsWith(`## [${version}]`))
if (start === -1) {
  console.error(`no CHANGELOG section for ${version}`)
  process.exit(1)
}

let end = lines.length
for (let i = start + 1; i < lines.length; i++) {
  if (lines[i].startsWith('## [')) {
    end = i
    break
  }
}

// Drop the heading line itself; the release title already carries the version.
const body = lines.slice(start + 1, end).join('\n').trim()
if (body === '') {
  console.error(`CHANGELOG section for ${version} is empty`)
  process.exit(1)
}

const links = withLinks
  ? `\n\n[查看 npm 发布包](https://www.npmjs.com/package/dsh-appshot/v/${version}) · [完整变更](https://github.com/sizhe03/dsh-appshot/blob/main/CHANGELOG.md)`
  : ''

process.stdout.write(`${body}${links}\n`)
