import { INKS, isHex } from '../shared/inks.js'
import { SHAPES, markupCache, maskCache, bumpShapeRevision } from '../shared/characters.js'
import { createSource } from './sources.js'
import { THEME_KEYS } from '../shared/appearance.js'
import { FONT_RANGES, FONT_ROUTE, REPLY_FACES, REPLY_FAMILY } from '../shared/reply-fonts.js'
import { bubbleFollows, BUILT_IN_THEMES, darkAccent, derivePaletteTokens, lightAccent, rgba, resolveThemes } from '../shared/theme-palette.js'

export { accentIn, botTintStyle, darkAccent } from '../shared/theme-palette.js'

// -------------------------------------------------------------------------
// Themes. A theme names eight colors per mode; every `--bt-*` variable and the shell
// tokens derive from them, so a registered theme recolors the whole team UI.

// Bot replies in the bundled serif: Source Serif 4 for Latin, Noto Serif SC for Chinese.
// DSH resolves its Markdown font tokens on body, so rebinding --dsw-font-family here
// would not reach them; the reply sets font-family on the Markdown root, headings and
// table cells instead, which DSH draws with `font` shorthands. Only the Markdown is set:
// the bubble also holds interface parts (the fold note and button). The model picker's
// greeting is plain text in a bubble that stands for the Bot's first message, so it is set
// too. Code keeps its own family, and a text font the user set in Settings still wins.
const fontFace = ({ file, style, weight, range }) => `@font-face{font-family:"${REPLY_FAMILY}";src:url(${FONT_ROUTE}/${file}) format("woff2");font-style:${style};font-weight:${weight};font-display:swap;unicode-range:${FONT_RANGES[range]}}`
export const SERIF_REPLIES = `${REPLY_FACES.map(fontFace).join('\n')}
.bt-look-bot,.bt-model-dock .bt-bubble,.bt-bubble .bt-md,.bt-bubble .bt-md :is(h1,h2,h3,h4,h5,h6,th,td){font-family:var(--bt-reply-font,"${REPLY_FAMILY}","Source Han Serif SC","Noto Serif CJK SC","Songti SC"),var(--bt-reply-font-default,sans-serif)}`
// The color sets live in shared/theme-palette.js so the phone derives the same look;
// the desktop layers its web extras (the serif reply stylesheet) onto them here.
const THEMES = { ...BUILT_IN_THEMES, fei: { ...BUILT_IN_THEMES.fei, css: SERIF_REPLIES } }
// While a background shows (appearance.js): one wash of the main color at the chosen
// opacity lies over the picture, and the page panes on top of it are clear (`--bt-pane`,
// DSH's base fill). DSH nests several panes on the same base color, so panes that each let
// the picture through would stack into a solid color again. Floating surfaces on the main
// color (Settings, panels, docks) stay nearly solid, so they read over the page; the sidebar
// keeps a light tint of its own color, cards stay nearly solid.
const SIDEBAR_TINT = 0.4
const FLOATING = 0.94
const round = alpha => Math.round(alpha * 100) / 100
export const washColor = (mode, alpha) => rgba(mode.bg, alpha)
export const surfaceVars = (mode, alpha) => `--bt-pane:transparent;--bt-wash:${washColor(mode, alpha)};--bt-skin-main:${rgba(mode.bg, FLOATING)};--bt-skin-sidebar:${rgba(mode.sidebar, SIDEBAR_TINT)};--bt-skin-card:${rgba(mode.card, round(Math.max(FLOATING, alpha + 0.06)))}`
export const surfaceColors = theme => ({ light: { bg: 'transparent', sidebar: rgba(theme.light.sidebar, SIDEBAR_TINT) }, dark: { bg: 'transparent', sidebar: rgba(theme.dark.sidebar, SIDEBAR_TINT) } })
export const veilColors = alpha => ({ light: rgba('#ffffff', alpha), dark: rgba('#000000', alpha) })
const channels = hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16))
const distance = (a, b) => Math.max(...channels(a).map((value, index) => Math.abs(value - channels(b)[index])))
// Series colors of charts after the first, which takes the accent. An ink the accent sits on
// goes last in a muted shade, so no two series look the same.
const CHART_INKS = ['tangerine', 'green', 'violet', 'sky', 'rose', 'yellow', 'brown']
export function chartInks(accent, dark) {
  const taken = ink => isHex(accent) && distance(INKS[ink][dark ? 1 : 0], accent) < 40
  return [
    ...CHART_INKS.filter(ink => !taken(ink)).map(ink => `var(--bt-ink-${ink})`),
    ...CHART_INKS.filter(taken).map(ink => `color-mix(in srgb,var(--bt-ink-${ink}) 45%,var(--bt-ink))`),
  ]
}
export function themeVars(mode, dark, accent = mode.accent) {
  const tokens = derivePaletteTokens(mode, dark, accent)
  return {
    '--bt-ink': tokens.ink, '--bt-ink-2': tokens.ink2, '--bt-ink-3': tokens.ink3,
    '--bt-bubble': tokens.bubble, '--bt-sidebar': `var(--bt-skin-sidebar, ${tokens.sidebar})`,
    '--bt-main': `var(--bt-skin-main, ${tokens.main})`, '--bt-solid-main': tokens.main, '--bt-card': `var(--bt-skin-card, ${tokens.card})`,
    '--bt-line': tokens.line, '--bt-line-2': tokens.line2,
    '--bt-hover': tokens.hover, '--bt-active': tokens.active,
    '--bt-accent': tokens.accent, '--bt-accent-ink': tokens.accentInk,
    '--bt-user': tokens.user, '--bt-user-ink': tokens.userInk,
    '--bt-tag-bg': tokens.tagBg, '--bt-tag-ink': tokens.tagInk,
    '--bt-warn': tokens.warn,
    '--bt-danger-ink': tokens.dangerInk,
    ...Object.fromEntries(chartInks(tokens.accent, dark).map((color, index) => [`--bt-chart-${index + 2}`, color])),
  }
}
const declarations = vars => Object.entries(vars).map(([name, value]) => `${name}:${value}`).join(';')
// `html body` outranks the base sheet's `body` rules without !important.
// In a chat with one Bot your bubble takes that Bot's color, in the modes whose bubble follows
// (bubbleFollows). The chat's root carries the Bot's tints (botTintStyle).
const botBubbleCss = ({ light, dark }, accent) => {
  if (!bubbleFollows(light) && !bubbleFollows(dark)) return ''
  const rule = (mode, scope, own, pale, deep) => {
    const { user, userOnDark, userFollows } = derivePaletteTokens(mode, scope !== '', own ?? mode.accent)
    // The settings preview shows the team's look, not the open chat's Bot.
    return `html body${scope}[data-bt-bot-tint],html body${scope} [data-bt-bot-tint]{--bt-user:${userFollows ? (userOnDark ? deep : pale) : user}}\nhtml body${scope} .bt-look{--bt-user:${user}}\n`
  }
  return rule(light, '', lightAccent(accent), 'var(--bt-bot-light-pale)', 'var(--bt-bot-light-deep)')
    + rule(dark, '[data-ds-dark-theme]', darkAccent(accent), 'var(--bt-bot-dark-pale)', 'var(--bt-bot-dark-deep)')
}
export const themeCss = (theme, accent) => `html body{${declarations(themeVars(theme.light, false, lightAccent(accent) ?? theme.light.accent))}}
html body[data-ds-dark-theme]{${declarations(themeVars(theme.dark, true, darkAccent(accent) ?? theme.dark.accent))}}
${botBubbleCss(theme, accent)}${theme.css ?? ''}`
// `surfaces` replaces the base and sidebar fills, so a background shows through DSH's frame too.
export const shellTokens = ({ light, dark }, surfaces = { light, dark }) => ({
  '--dsw-alias-bg-base': { light: surfaces.light.bg, dark: surfaces.dark.bg },
  '--dsw-specific-sidebar-fill': { light: surfaces.light.sidebar, dark: surfaces.dark.sidebar },
  '--dsw-specific-input-major': { light: light.bg, dark: dark.sidebar },
  '--dsw-alias-label-primary': { light: light.text, dark: dark.text },
  '--dsw-alias-label-secondary': { light: rgba(light.text, 0.74), dark: rgba(dark.text, 0.74) },
  '--dsw-alias-label-tertiary': { light: rgba(light.text, 0.6), dark: rgba(dark.text, 0.6) },
})

// Other plugins add character shapes and themes through `window.dshBot`, or queue
// calls on `window.dshBotQueue` before this plugin loads. A shape draws only its
// body; the eyes are cut out where `eyes.at` says, so it gets every state motion free.
const customThemes = {}
export const registry = createSource(0)
const isPoint = point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)
export function registerShape(id, shape) {
  if (typeof id !== 'string' || !/^[a-z][\w-]{0,31}$/.test(id)) throw new Error('Shape ids are lowercase words')
  if (typeof shape?.body !== 'function' || typeof shape.body('#000') !== 'string') throw new Error('A shape needs body(paint) returning SVG markup')
  const at = shape.eyes?.at
  if (!Array.isArray(at) || at.length !== 2 || !at.every(isPoint)) throw new Error('A shape needs eyes.at: two [x, y] points')
  const size = Number.isFinite(shape.size) && shape.size > 0 ? shape.size : 100
  const pick = (key, fallback) => (Number.isFinite(shape.eyes[key]) ? shape.eyes[key] : fallback)
  const eyes = at.map(([x, y]) => [x, y, pick('w', size * 0.1), pick('h', size * 0.23), pick('tilt', -27)])
  const previous = SHAPES[id]
  SHAPES[id] = {
    label: String(shape.label ?? id),
    size,
    body: shape.body,
    eyes,
    ...(typeof shape.wrap === 'string' ? { wrap: shape.wrap } : {}),
  }
  const refresh = () => {
    markupCache.clear()
    maskCache.clear()
    bumpShapeRevision()
    registry.set(value => value + 1)
  }
  refresh()
  return () => {
    if (previous) SHAPES[id] = previous
    else delete SHAPES[id]
    refresh()
  }
}
export function registerTheme(id, theme) {
  if (typeof id !== 'string' || !/^[a-z][\w-]{0,31}$/.test(id)) throw new Error('Theme ids are lowercase words')
  for (const mode of ['light', 'dark']) {
    for (const key of THEME_KEYS) if (!isHex(theme?.[mode]?.[key])) throw new Error(`Theme ${mode}.${key} must be a #rrggbb color`)
  }
  const previous = customThemes[id]
  customThemes[id] = { label: String(theme.label ?? id), light: theme.light, dark: theme.dark, css: typeof theme.css === 'string' ? theme.css : '' }
  registry.set(value => value + 1)
  return () => {
    if (previous) customThemes[id] = previous
    else delete customThemes[id]
    registry.set(value => value + 1)
  }
}
export const allThemes = () => ({ ...THEMES, ...customThemes })
// The team's own themes (`prefs.themes`, ids `my-…`) after the built-in and plugin ones. A
// saved theme that no longer passes the rules is left out, so it falls back to the default.
// Shared with the phone: shared/theme-palette.js resolveThemes, given the plugin registry.
export function themesOf(prefs) {
  const themes = resolveThemes(prefs, customThemes)
  // The desktop's extras (the serif stylesheet) ride only on the built-in Fei theme.
  return themes.fei === BUILT_IN_THEMES.fei ? { ...themes, fei: THEMES.fei } : themes
}

// How chat messages are drawn; a value the plugin does not know reads as the default.
// A width is a percent of the column: the bubbles' in either layout, the text's in the
// flat one.
export const MESSAGE_WIDTH = { min: 50, max: 100, step: 5 }
const percent = (value, initial) => (Number.isInteger(value) && value >= MESSAGE_WIDTH.min && value <= MESSAGE_WIDTH.max ? value : initial)
export const layoutOf = prefs => (prefs?.layout === 'flat' ? 'flat' : 'bubble')
export const effectsOf = prefs => (prefs?.effects === 'reduced' || prefs?.effects === 'off' ? prefs.effects : 'full')
export const thinkingShown = prefs => prefs?.thinking === true
export const widthOf = prefs => percent(prefs?.width, 80)
export const flatWidthOf = prefs => percent(prefs?.flatWidth, 100)
