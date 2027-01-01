// Pure theme-editing & derivation math (Settings -> Appearance and VS Code theme import).
// Split out of `src/client/themes.js` so desktop cold-start eager JS omits editor-only
// color derivation while on-demand settings/theme-import chunks load it lazily.
import { isHex, luminance } from './inks.js'
import { BASE_KEYS, contrast, READABLE } from './appearance.js'
import { accentInk, bubbleFollows, bubbleTint } from './theme-palette.js'

// Where a new background starts when the user picks its kind (appearance-page.js).
export const BACKGROUND_STARTS = { color: { light: '#dfe6f5', dark: '#1d2433' }, from: '#9ab6ff', to: '#f7c6d9' }
// What a VS Code theme that names no usable editor background or accent falls back to
// (vscode-theme-import.js): the canvas of VS Code's own default themes, and the blue of
// its default button, which is also DeepSeek's accent.
export const VSCODE_DEFAULTS = { dark: '#1e1e1e', light: '#ffffff', accent: '#4d6bfe' }

// The basic colors (Settings → Appearance): a new background or text color moves the other
// surfaces with it. Each surface keeps its place between background and text, channel by
// channel, so a theme's tint (Paper's warm sidebar) carries over. Your bubble and its text
// follow the text and background when they were near them, and keep their own color when
// the theme gave them one (Moonlight's blue).
const channels = hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16))
const toHex = rgb => `#${rgb.map(value => Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, '0')).join('')}`
const distance = (a, b) => Math.max(...channels(a).map((value, index) => Math.abs(value - channels(b)[index])))
// Which basic color a bubble color sat on, if any: the nearer one within 24 a channel.
const anchorOf = (color, mode) => {
  const [toText, toBg] = [distance(color, mode.text), distance(color, mode.bg)]
  if (Math.min(toText, toBg) > 24) return undefined
  return toText <= toBg ? 'text' : 'bg'
}
// A channel where background and text are this close says nothing about a surface's place.
const SPAN = 16

/**
 * @param {object} mode - a theme's eight colors for one mode
 * @param {{ bg?: string, text?: string }} change
 * @returns {object} the mode with the change and the surfaces that follow it
 */
export function followBasics(mode, change) {
  const next = { ...mode, ...change }
  const [bg, text, newBg, newText] = [mode.bg, mode.text, next.bg, next.text].map(channels)
  const spans = bg.map((value, index) => text[index] - value)
  for (const key of ['sidebar', 'bubble', 'card']) {
    const at = channels(mode[key]).map((value, index) => (Math.abs(spans[index]) >= SPAN ? (value - bg[index]) / spans[index] : undefined))
    const known = at.filter(value => value !== undefined)
    if (known.length === 0) continue
    const mean = known.reduce((sum, value) => sum + value, 0) / known.length
    next[key] = toHex(at.map((value, index) => newBg[index] + (value ?? mean) * (newText[index] - newBg[index])))
  }
  // Your bubble and its text never land on the same color: when both sat on one basic color,
  // both keep their own.
  const [user, userText] = [anchorOf(mode.user, mode), anchorOf(mode.userText, mode)]
  if (user !== userText || user === undefined) {
    if (user !== undefined) next.user = next[user]
    if (userText !== undefined) next.userText = next[userText]
  }
  // A bubble that is the tint of the accent (DeepSeek) stays one, for the new text color.
  if (bubbleFollows(mode)) {
    const onDark = luminance(next.text) > 0.4
    next.user = bubbleTint(next.accent, onDark)
    next.userText = [next.text, onDark ? '#ffffff' : '#141414'].find(color => contrast(color, next.user) >= READABLE)
    return next
  }
  // One of the pair keeps its own color (Moonlight's blue bubble): the other one follows
  // whichever basic color reads on it, when the one it sat on no longer does.
  const basics = [next.bg, next.text]
  const readOn = other => basics.reduce((best, color) => (contrast(color, other) > contrast(best, other) ? color : best))
  if (user === undefined && userText !== undefined && contrast(next.userText, next.user) < READABLE) next.userText = readOn(next.user)
  if (userText === undefined && user !== undefined && contrast(next.user, next.userText) < READABLE) next.user = readOn(next.userText)
  return next
}

/**
 * The colors with a new background or text color, the other surfaces placed as they sat in
 * the colors before the first of a run of such changes. Those are kept with the colors
 * (`base`), so a background that passes close to the text on its way loses nothing, also
 * when the change after it comes another day. A color set on its own drops `base`.
 * @param {object} colors - one mode of a theme, maybe with its `base`
 * @param {{ bg?: string, text?: string }} change
 */
export function moveBasics(colors, change) {
  const base = colors.base ?? Object.fromEntries(BASE_KEYS.map(key => [key, colors[key]]))
  const moved = followBasics({ ...colors, ...base }, { bg: colors.bg, text: colors.text, ...change })
  return { ...colors, ...Object.fromEntries(BASE_KEYS.map(key => [key, moved[key]])), base }
}

/** The colors with a new accent. A bubble that is the tint of the accent moves with it. */
export function moveAccent(colors, accent) {
  const follow = mode => (bubbleFollows({ ...mode, accent: colors.accent }) ? { ...mode, user: bubbleTint(accent, luminance(mode.userText) > 0.4) } : mode)
  return { ...follow(colors), accent, ...colors.base ? { base: follow(colors.base) } : {} }
}

// Deriving a whole mode from two picked colors (the canvas and the accent, in Settings →
// Appearance): the surfaces are small lightness steps off the canvas in the mode's
// direction, the text is as soft as the contrast target allows, and your bubble takes the
// accent with the same ink the accent buttons use.
const hslOf = (hex) => {
  const [r, g, b] = channels(hex).map(value => value / 255)
  const [hi, lo] = [Math.max(r, g, b), Math.min(r, g, b)]
  const l = (hi + lo) / 2
  if (hi === lo) return [0, 0, l]
  const d = hi - lo
  const s = d / (1 - Math.abs(2 * l - 1))
  const h = hi === r ? 60 * (((g - b) / d) % 6) : hi === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4)
  return [h < 0 ? h + 360 : h, s, l]
}
const hexOfHsl = (h, s, l) => {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  const rgb = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x]
  return toHex(rgb.map(value => (value + m) * 255))
}
const toward = (from, to, ratio) => toHex(channels(from).map((value, index) => value + (channels(to)[index] - value) * ratio))
// Readable text starts soft (the built-in themes' inks); on a mid-tone canvas, where even
// pure black or pure white barely reads, it strengthens toward the pure endpoint.
const TEXT_TARGET = 7
const readableOn = (ink, canvas) => {
  const pure = contrast('#000000', canvas) >= contrast('#ffffff', canvas) ? '#000000' : '#ffffff'
  if (contrast(ink, canvas) >= TEXT_TARGET) return ink
  for (let step = 1; step <= 6; step += 1) {
    const moved = toward(ink, pure, step / 6)
    if (contrast(moved, canvas) >= TEXT_TARGET) return moved
  }
  return pure
}

/**
 * The eight colors of one mode derived from a canvas and an accent.
 * @param {string} canvasHex - the main background, `#rrggbb`
 * @param {string} accentHex - the accent, `#rrggbb`
 * @param {'light' | 'dark'} [appearance] - force a mode; by default the canvas's lightness decides
 * @returns {{ accent: string, bg: string, text: string, sidebar: string, bubble: string, card: string, user: string, userText: string }}
 */
export function deriveThemeMode(canvasHex, accentHex, appearance) {
  if (!isHex(canvasHex) || !isHex(accentHex)) throw new TypeError('A canvas and an accent as #rrggbb colors')
  const canvas = canvasHex.toLowerCase()
  const accent = accentHex.toLowerCase()
  const [hue, saturation, lightness] = hslOf(canvas)
  const dark = appearance === undefined ? lightness < 0.5 : appearance === 'dark'
  const step = (delta) => hexOfHsl(hue, saturation, Math.min(1, Math.max(0, lightness + delta)))
  const text = readableOn(dark ? '#f2f2f2' : '#141414', canvas)
  // Surfaces step off the canvas in the mode's direction; on a mid-tone canvas where a
  // step toward the chosen text drops below READABLE, step the same distance away instead.
  const awaySign = contrast(text, '#000000') > contrast(text, '#ffffff') ? -1 : 1
  const surface = (delta) => {
    const preferred = step(delta)
    if (contrast(text, preferred) >= READABLE) return preferred
    return step(awaySign * Math.abs(delta))
  }
  return {
    accent,
    bg: canvas,
    text,
    sidebar: surface(dark ? 0.03 : -0.03),
    bubble: surface(dark ? 0.075 : -0.075),
    // Cards float a little lighter than the canvas in both modes.
    card: surface(0.045),
    user: accent,
    userText: accentInk(accent),
  }
}
