function quoteFilename(source, location) {
  let name = source.split(/[/\\]/).at(-1)
  if (/^https?:\/\//i.test(source)) {
    name = URL.parse(source)?.hostname ?? ''
  } else {
    name = name.replace(/\.[^.]+$/, '')
  }
  const safe = (value, limit) => Array.from(value.replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, '-').trim()).slice(0, limit).join('').replace(/[. ]+$/, '')
  const stem = safe(name, 72) || 'Preview quote'
  const suffix = safe(location, 36)
  return `${stem}${suffix ? ` - ${suffix}` : ''}.txt`
}

// An outside-workspace preview carries the host's absolute path in `file.path`; quoting it
// would copy the user's name and directory layout into an attachment the composer card hides.
export function previewQuoteSource(file) {
  const name = typeof file?.name === 'string' ? file.name : ''
  if (file?.outsideWorkspace === true) return name
  return (typeof file?.path === 'string' && file.path) || name
}

export function previewQuoteFile(excerpt) {
  const { text, source: rawSource, location: rawLocation } = excerpt ?? {}
  const metadata = value => typeof value === 'string'
    ? value.replace(/[\r\n\t]+/g, ' ').replace(/(?![\u200c\u200d])[\p{Cc}\p{Cf}]/gu, '').trim()
    : ''
  const source = metadata(rawSource)
  if (typeof text !== 'string' || !text.trim() || !source) return null
  const location = metadata(rawLocation)
  const content = `Source: ${source}${location ? ` (${location})` : ''}\n\n${text.trim()}`
  return {
    file: new File([content], quoteFilename(source, location), { type: 'text/plain' }),
    text: content,
  }
}

export function pdfPreviewSelection(stage, selection, url) {
  if (!selection?.rangeCount) return null
  const text = selection.toString().trim()
  if (!text) return null
  const range = selection.getRangeAt(0)
  const { startContainer, endContainer } = range
  if (!stage.contains(startContainer) || !stage.contains(endContainer)) return null
  let first = null
  let last = null
  for (const layer of stage.querySelectorAll('.page[data-page-number] .textLayer')) {
    if (!range.intersectsNode(layer)) continue
    const slice = range.cloneRange()
    const end = layer.childNodes.length
    if (range.comparePoint(layer, 0) >= 0) slice.setStart(layer, 0)
    if (range.comparePoint(layer, end) <= 0) slice.setEnd(layer, end)
    if (!slice.toString().trim()) continue
    const page = Number(layer.closest('.page').dataset.pageNumber)
    first ??= page
    last = page
  }
  return first > 0 && last >= first ? { url, text, first, last } : null
}

export function dispatchPreviewQuote({ sessionId, excerpt, roster, chat, actions, currentPart, t }) {
  const snapshot = roster.getSnapshot()
  if (snapshot.readOnly) {
    actions.notice(t('Read-only'))
    return
  }
  const quote = sessionId ? previewQuoteFile(excerpt) : null
  if (!quote) {
    actions.notice(t('Select text'))
    return
  }
  let accepted = false
  const bot = snapshot.byId?.[sessionId]
  const room = snapshot.roomsById?.[sessionId]
  const target = bot && (sessionId === bot.id || bot.parts?.includes(sessionId)) ? currentPart(bot)
    : room && (sessionId === room.id || room.ownParts?.includes(sessionId)) ? room.sessionId ?? room.id
      : sessionId
  chat.emit('attach-preview-quote', { sessionId: target, quote, accept: () => { accepted = true } })
  if (!accepted) actions.notice(t('Session unavailable'))
}
