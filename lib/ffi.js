/**
 * koffi loader with a fallback chain.
 *
 * A plugin cannot assume it can reach the host installation's node_modules:
 * the loader only guarantees that *its own* dependencies resolve. koffi is a
 * deployment dependency of the desktop app, so the first candidate points at
 * the running installation; the rest cover a linked checkout, a profile-level
 * install, and finally a plain dependency the publisher bundled.
 */
import { createRequire } from 'node:module'
import path from 'node:path'

const require_ = createRequire(import.meta.url)

/**
 * Candidate koffi locations, most specific first.
 * @returns {string[]} absolute paths to try.
 */
function candidates() {
  const out = []

  // Running installation: DSH 0.3+ unpacks native addons under app.asar.unpacked,
  // while 0.2.x keeps them under resources/app/dsh/node_modules/koffi.
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir) {
    const unpackedInstallDir = installDir.replace(/app\.asar(?=[\\/]|$)/u, 'app.asar.unpacked')
    if (unpackedInstallDir !== installDir) {
      out.push(path.join(unpackedInstallDir, 'node_modules', 'koffi'))
    }
    out.push(path.join(installDir, 'node_modules', 'koffi'))
  }

  // Electron main process exposes its own resources directory.
  if (process.resourcesPath) {
    out.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi'))
    out.push(path.join(process.resourcesPath, 'app', 'dsh', 'node_modules', 'koffi'))
  }

  // Profile-level install, for a linked or npm-installed plugin.
  const profileDir = process.env.DSH_PROFILE_DIR
  if (profileDir) out.push(path.join(profileDir, 'node_modules', 'koffi'))

  // Bundled with the plugin itself.
  out.push('koffi')

  return out
}

/**
 * Load koffi from the first location that resolves.
 * @returns {object} the koffi module.
 * @throws {Error} naming every attempted location.
 */
function load() {
  const failures = []
  for (const candidate of candidates()) {
    try {
      return require_(candidate)
    } catch (error) {
      failures.push(`${candidate}: ${error && error.message ? error.message : String(error)}`)
    }
  }
  throw new Error(`koffi could not be loaded.\n${failures.join('\n')}`)
}

export default load()
