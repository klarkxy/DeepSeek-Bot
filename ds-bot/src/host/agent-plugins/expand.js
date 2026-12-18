// Single, non-recursive replacement of ${PLUGIN_ROOT} and ${PLUGIN_DATA}.
const PLACEHOLDERS = Object.freeze({
  PLUGIN_ROOT: '${PLUGIN_ROOT}',
  PLUGIN_DATA: '${PLUGIN_DATA}',
})

export function expandPlaceholders(text, { pluginRoot, pluginData }) {
  if (typeof text !== 'string') return text
  let out = ''
  let rest = text
  while (rest.length > 0) {
    const rootAt = rest.indexOf(PLACEHOLDERS.PLUGIN_ROOT)
    const dataAt = rest.indexOf(PLACEHOLDERS.PLUGIN_DATA)
    let at = -1
    let token = null
    let replacement = null
    if (rootAt !== -1 && (dataAt === -1 || rootAt <= dataAt)) {
      at = rootAt
      token = PLACEHOLDERS.PLUGIN_ROOT
      replacement = pluginRoot
    } else if (dataAt !== -1) {
      at = dataAt
      token = PLACEHOLDERS.PLUGIN_DATA
      replacement = pluginData
    }
    if (at === -1) {
      out += rest
      break
    }
    out += rest.slice(0, at) + replacement
    rest = rest.slice(at + token.length)
  }
  return out
}

export function expandList(values, paths) {
  return (values ?? []).map(value => expandPlaceholders(value, paths))
}

export function expandMap(values, paths) {
  const out = {}
  for (const [key, value] of Object.entries(values ?? {})) {
    out[key] = expandPlaceholders(value, paths)
  }
  return out
}
