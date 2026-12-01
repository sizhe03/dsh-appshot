import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const choices = {
  hotkey: ['ctrl-ctrl', 'none'],
  destination: ['automatic', 'current', 'new'],
  captureText: [true, false],
  sound: [true, false],
}

export function settingsPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(choices).flatMap(([key, allowed]) =>
    allowed.includes(value[key]) ? [[key, value[key]]] : [],
  ))
}

export function readSettings(path, config, log) {
  const defaults = { hotkey: 'ctrl-ctrl', destination: 'automatic', captureText: true, sound: true }
  let saved
  try {
    saved = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') log?.(`settings read failed: ${error.message}`)
  }
  return { ...defaults, ...settingsPatch(config), ...settingsPatch(saved) }
}

export function writeSettings(path, settings) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(settings) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}
