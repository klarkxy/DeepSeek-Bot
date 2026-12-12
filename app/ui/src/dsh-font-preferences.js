// Desktop DSH font settings use the same computer-scoped preferences as Appearance.
// A plugin always reads a cached immutable snapshot; only explicit field changes are saved.
import { readAppearance, FONT_SIZE, CODE_FONT_SIZE, TERMINAL_FONT_SIZE } from '../../../ds-bot/src/shared/appearance.js'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'

const SIZE_FIELDS = {
  text: ['fontSize', FONT_SIZE],
  code: ['codeFontSize', CODE_FONT_SIZE],
  terminal: ['terminalFontSize', TERMINAL_FONT_SIZE],
}
const FAMILY_FIELDS = { text: 'uiFont', code: 'codeFont', terminal: 'terminalFont' }
const snapshotOf = (look) => Object.freeze({
  fontSizes: Object.freeze(Object.fromEntries(Object.entries(SIZE_FIELDS).map(([role, [field, bounds]]) => [role, look[field] ?? bounds.initial]))),
  fontFamilies: Object.freeze(Object.fromEntries(Object.entries(FAMILY_FIELDS).map(([role, field]) => [role, look[field] ?? '']))),
})
export const DEFAULT_FONT_PREFERENCES = snapshotOf({})

export function createDshFontPreferences({ getRoster, subscribeRoster, setPrefs }) {
  let signature
  let snapshot
  const getTheme = () => {
    const look = readAppearance(getRoster()?.prefs?.appearance)
    const next = JSON.stringify([
      look.fontSize, look.codeFontSize, look.terminalFontSize,
      look.uiFont, look.codeFont, look.terminalFont,
    ])
    if (signature !== next) {
      signature = next
      snapshot = snapshotOf(look)
    }
    return snapshot
  }
  const write = (field, value) => {
    if (getRoster()?.readOnly || !field) return
    void Promise.resolve().then(() => setPrefs({ appearance: { [field]: value } }))
      .catch(error => noteClientError('dsh-font-preferences', error))
  }
  return Object.freeze({
    getTheme,
    subscribe(listener) {
      let previous = getTheme()
      return subscribeRoster(() => {
        const next = getTheme()
        if (previous === next) return
        previous = next
        listener(next)
      })
    },
    setFontSize(role, px) {
      if (!Object.hasOwn(SIZE_FIELDS, role) || !Number.isInteger(px)) return
      const [field, bounds] = SIZE_FIELDS[role]
      if (px >= bounds.min && px <= bounds.max) write(field, px)
    },
    setFontFamily(role, value) {
      if (!Object.hasOwn(FAMILY_FIELDS, role) || typeof value !== 'string') return
      write(FAMILY_FIELDS[role], value.trim() || null)
    },
  })
}
