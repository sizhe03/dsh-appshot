/**
 * One appshot: capture the frontmost window, image and text together.
 *
 * The shape of a snapshot follows Codex's Appshots: the image travels as a
 * normal attachment, and the accessibility text travels beside it in a
 * tagged envelope. Keeping them separate means the model gets searchable
 * text without paying vision tokens to re-read what it can already read,
 * while the image still covers anything the tree cannot describe.
 */

/**
 * Escape a value for use inside a double-quoted attribute.
 * @param {string} value - raw text.
 * @returns {string} escaped text safe to embed.
 */
function attr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
}

/**
 * Escape text content so a window cannot inject its own closing tag.
 *
 * A page that renders the literal string `</appshot>` would otherwise end the
 * envelope early and let the rest of its content pose as instructions.
 *
 * @param {string} value - raw accessibility text.
 * @returns {string} escaped text.
 */
function body(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/** Report text received and known truncation, without inferring window coverage. */
export function appshotTextStatus(captureText, { text, truncated }) {
  if (!captureText) return 'disabled'
  if (!text.trim()) return 'unavailable'
  return truncated === true ? 'partial' : 'captured'
}

/**
 * Build the tagged envelope for one captured window.
 *
 * The body keeps the indented tree the extractor produces, with each line
 * carrying depth, control type, and state. Keeping that shape is what lets a
 * model tell an editable address bar from a button that merely says the same
 * words — a flat list of names would lose it.
 *
 * @param {object} input - snapshot fields.
 * @param {string} input.appName - owning application or process name.
 * @param {string} [input.windowTitle] - window title.
 * @param {string} [input.imageName] - attachment name the image travels under.
 * @param {string} input.axText - accessibility tree text.
 * @param {string} [input.textStatus] - accessibility capture outcome.
 * @param {string} [input.method] - pixel capture method.
 * @returns {string} the envelope, or an empty string without text or capture status.
 */
export function buildAppshotEnvelope({ appName, windowTitle, imageName, axText, textStatus, method }) {
  const text = axText?.trim()
  if (!text && !textStatus) return ''

  const attributes = [`app="${attr(appName)}"`]
  if (windowTitle && windowTitle.trim()) attributes.push(`window-title="${attr(windowTitle.trim())}"`)
  if (imageName) attributes.push(`image="${attr(imageName)}"`)
  if (textStatus) attributes.push(`text-status="${attr(textStatus)}"`)
  if (textStatus === 'captured') attributes.push('text-coverage="unknown"')
  if (method === 'screen') attributes.push('capture-method="screen"')

  // A short header mirrors what a capture is: which window, in which app, with
  // the tree beneath it. Without it the first lines read as anonymous controls.
  const header = `Window: "${windowTitle || ''}", App: ${appName}.`

  return [
    `<appshot ${attributes.join(' ')}>`,
    body(header),
    ...(text ? [body(text)] : []),
    '</appshot>',
  ].join('\n')
}

/**
 * Compose the text that accompanies a snapshot in the prompt.
 *
 * Deliberately short: the envelope already carries everything, and extra
 * framing text competes with the user's own message for attention.
 *
 * @param {object} input - capture facts.
 * @param {string} input.windowTitle - window title of the captured window.
 * @param {boolean} input.hasText - whether an accessibility envelope exists.
 * @param {string} [input.method] - how the pixels were obtained.
 * @returns {string} prompt text to append beside the attachment.
 */
export function buildAppshotNote({ windowTitle, hasText, method }) {
  const lines = ['# Applications mentioned by the user:', '']
  const title = windowTitle && windowTitle.trim() ? windowTitle.trim() : 'Untitled window'
  lines.push(`Captured the frontmost window: ${title}`)
  if (!hasText) {
    lines.push('')
    lines.push(
      'This window exposes no accessibility text, so only the image is attached. ' +
        'Read the image directly.',
    )
  }
  if (method === 'screen') {
    lines.push('')
    lines.push(
      'The window could not be captured directly, so the image is a screen copy ' +
        'and may include overlapping windows.',
    )
  }
  return lines.join('\n')
}

/**
 * A filename for the captured image.
 *
 * Window titles contain characters Windows forbids in filenames, and can be
 * long enough to break a path, so the title is reduced to a short slug.
 *
 * @param {string} windowTitle - window title.
 * @param {Date} [at] - capture time.
 * @returns {string} a safe `.png` name.
 */
export function imageName(appName, windowTitle, at = new Date()) {
  return `${baseName(appName, windowTitle, at)}.png`
}

/**
 * A filename for the accessibility tree that travels beside the image.
 *
 * Both files share a stem so the model can tell they belong to one capture.
 *
 * @param {string} appName - owning application name.
 * @param {string} windowTitle - window title.
 * @param {Date} [at] - capture time.
 * @returns {string} a safe `.txt` name.
 */
export function textName(appName, windowTitle, at = new Date()) {
  return `${baseName(appName, windowTitle, at)}.txt`
}

/**
 * Shared filename stem for one capture's two attachments.
 * @param {string} windowTitle - window title.
 * @param {Date} at - capture time.
 * @returns {string} a filesystem-safe stem without extension.
 */
/**
 * Filesystem-safe stem for one capture.
 *
 * The application name leads, because that is the fact a reader needs first:
 * `chrome-新标签页-2026-11-27T...` reads better than a reversed title, and it
 * keeps every capture from one app grouped in a file listing.
 *
 * @param {string} appName - owning application name.
 * @param {string} windowTitle - window title.
 * @param {Date} at - capture time.
 * @returns {string} a stem without extension.
 */
function baseName(appName, windowTitle, at) {
  const stamp = at.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const clean = (value, limit) =>
    String(value || '')
      .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, limit)
      .replace(/^-+|-+$/g, '')

  const app = clean(appName, 24)
  const title = clean(windowTitle, 40)

  if (app && title) return `${app}-${title}-${stamp}`
  if (app) return `${app}-${stamp}`
  if (title) return `${title}-${stamp}`
  return `appshot-${stamp}`
}
