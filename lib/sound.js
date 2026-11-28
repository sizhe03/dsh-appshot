/**
 * Shutter sound: a short synthesized click, no audio asset required.
 *
 * A captured appshot is silent otherwise, and silence reads as "nothing
 * happened" when the target window is fullscreen or the composer is off
 * screen. The sound is the immediate confirmation that the press registered.
 *
 * Synthesized rather than sampled so the package carries no binary asset and
 * the tone stays tweakable in one place.
 */
import koffi from './ffi.js'

const winmm = koffi.load('winmm.dll')

const PlaySoundW = winmm.func('int PlaySoundW(void* pszSound, void* hmod, uint32_t fdwSound)')

/** SND_MEMORY: interpret `pszSound` as a pointer to a WAV image in memory. */
const SND_MEMORY = 0x0004
/** SND_NODEFAULT: play nothing rather than a system default if memory fails. */
const SND_NODEFAULT = 0x0002
/** SND_ASYNC: return immediately so the capture is never held up by audio. */
const SND_ASYNC = 0x0001

/**
 * Build a short WAV of a soft two-tone click.
 *
 * The first tone is a high, brief transient; the second is a quieter body a
 * few milliseconds later. Together they read as a mechanical shutter rather
 * than a beep.
 *
 * @param {object} [options] - tone options.
 * @param {number} [options.sampleRate] - samples per second.
 * @returns {Buffer} a complete RIFF/WAVE file.
 */
function buildClick(options = {}) {
  const sampleRate = options.sampleRate ?? 44100
  const durationMs = 90
  const total = Math.floor((sampleRate * durationMs) / 1000)
  const samples = new Int16Array(total)

  for (let i = 0; i < total; i++) {
    const t = i / sampleRate
    const ms = (i / sampleRate) * 1000

    // Transient: fast attack, exponential decay, bright.
    const attack = Math.min(1, ms / 1.2)
    const decay = Math.exp(-ms / 12)
    const transient = Math.sin(2 * Math.PI * 2400 * t) * attack * decay * 0.5

    // Body: slightly lower, arrives a moment later, shorter.
    const bodyStart = ms - 9
    const body =
      bodyStart > 0
        ? Math.sin(2 * Math.PI * 1600 * bodyStart * 0.001) *
          Math.exp(-bodyStart / 18) *
          0.22
        : 0

    // Fade the tail so the file never ends on a discontinuity.
    const tailFade = ms > durationMs - 15 ? Math.max(0, (durationMs - ms) / 15) : 1

    const value = (transient + body) * tailFade
    samples[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)))
  }

  const dataBytes = samples.length * 2
  const buffer = Buffer.alloc(44 + dataBytes)

  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataBytes, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16) // PCM chunk size
  buffer.writeUInt16LE(1, 20) // PCM
  buffer.writeUInt16LE(1, 22) // mono
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * 2, 28) // byte rate
  buffer.writeUInt16LE(2, 32) // block align
  buffer.writeUInt16LE(16, 34) // bits per sample
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataBytes, 40)

  for (let i = 0; i < samples.length; i++) {
    buffer.writeInt16LE(samples[i], 44 + i * 2)
  }

  return buffer
}

/**
 * Play the shutter sound.
 *
 * Uses SND_MEMORY so nothing is written to disk and no asset is shipped.
 * The buffer is kept referenced for the process lifetime: SND_ASYNC returns
 * before playback ends, and freeing the memory underneath Win32 would produce
 * a click of a different kind.
 *
 * @param {object} [options] - playback options.
 * @param {number} [options.volume] - unused placeholder for future shaping.
 * @returns {boolean} whether playback was started.
 */
export function playShutter(options = {}) {
  try {
    if (!wavImage) {
      wavImage = buildClick(options)
      // Keep koffi from treating the buffer as a JS string.
      wavPointer = koffi.decode(wavImage, 'uint8_t', -1)
    }
    const result = PlaySoundW(wavImage, null, SND_MEMORY | SND_ASYNC | SND_NODEFAULT)
    return result !== 0
  } catch {
    // Audio is cosmetic: a failure must never affect the capture.
    return false
  }
}

/** Cached WAV image so the click is not rebuilt per press. */
let wavImage = null
/** @type {unknown} */
let wavPointer = null
