// Screen-share frame capture. Loaded only when a submit actually needs a frame: one
// Canvas draw of the hidden video, then JPEG encoding and a size/quality ladder that
// fits the same frame inside the composer's attachment limits.
import { t } from '../../../ds-bot/src/client/i18n.js'

export const SCREEN_SHARE_MAX_EDGE = 1920
export const SCREEN_SHARE_JPEG_QUALITY = 0.82
const MIN_QUALITY = 0.4
const SCALE_STEP = 0.8

const screenShareFiles = new WeakSet()

export function markScreenShareFile(file) {
  if (file && typeof file === 'object') screenShareFiles.add(file)
  return file
}

export function isScreenShareFile(file) {
  return Boolean(file && typeof file === 'object' && screenShareFiles.has(file))
}

export function hasScreenShareFile(items) {
  return (items ?? []).some(item => isScreenShareFile(item?.file))
}

export class ScreenShareFrameError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ScreenShareFrameError'
    this.code = code
  }
}

const stagedByteCost = (size, isImage) => (isImage ? Math.ceil(size / 3) * 4 : size)

// The largest JPEG the next attachment may be after counting the draft's current files:
// single image size, total image bytes, image count, and the Base64-inflated batch budget.
export function screenShareFrameBudget(limits = {}, existingItems = []) {
  const imageTypes = limits?.imageTypes
  const acceptsJpeg = !imageTypes || (typeof imageTypes.has === 'function' ? imageTypes.has('image/jpeg') : Array.isArray(imageTypes) ? imageTypes.includes('image/jpeg') : true)
  if (!acceptsJpeg) return { ok: false, reason: 'type', allowedBytes: 0 }
  const existing = Array.isArray(existingItems) ? existingItems : []
  const usedImages = existing.filter(item => item?.isImage).length
  const maxImages = Number.isFinite(limits?.maxImagesPerMessage) ? limits.maxImagesPerMessage : null
  if (maxImages !== null && usedImages + 1 > maxImages) return { ok: false, reason: 'count', allowedBytes: 0, count: maxImages }
  const usable = existing.filter(item => item?.isImage).reduce((sum, item) => sum + (Number.isFinite(item?.size) ? item.size : 0), 0)
  let allowed = Number.isFinite(limits?.maxImageBytes) ? limits.maxImageBytes : Infinity
  if (Number.isFinite(limits?.maxMessageImageBytes)) allowed = Math.min(allowed, limits.maxMessageImageBytes - usable)
  if (Number.isFinite(limits?.maxBatchBytes)) {
    const used = existing.reduce((sum, item) => sum + stagedByteCost(Number.isFinite(item?.size) ? item.size : 0, item?.isImage === true), 0)
    allowed = Math.min(allowed, Math.floor(Math.max(0, limits.maxBatchBytes - used) / 4) * 3)
  }
  if (!Number.isFinite(allowed) || allowed <= 0) return { ok: false, reason: 'budget', allowedBytes: 0 }
  return { ok: true, allowedBytes: allowed }
}

const toBlob = (canvas, quality) => new Promise((resolve) => {
  try {
    if (typeof canvas?.toBlob !== 'function') { resolve(null); return }
    canvas.toBlob(blob => resolve(blob ?? null), 'image/jpeg', quality)
  } catch {
    resolve(null)
  }
})

export async function captureScreenShareFrame({
  video,
  limits = {},
  existingItems = [],
  document: doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null,
  File: FileCtor = globalThis.File,
  maxEdge = SCREEN_SHARE_MAX_EDGE,
  initialQuality = SCREEN_SHARE_JPEG_QUALITY,
} = {}) {
  if (!video || !(Number(video.readyState) >= 2) || !(Number(video.videoWidth) > 0) || !(Number(video.videoHeight) > 0)) {
    throw new ScreenShareFrameError('not-ready', t('Screen sharing frame is not ready. Pause screen sharing to send your message.'))
  }
  const budget = screenShareFrameBudget(limits, existingItems)
  if (!budget.ok) {
    if (budget.reason === 'count') throw new ScreenShareFrameError('count', t('Too many images (max {count})', { count: budget.count }))
    if (budget.reason === 'type') throw new ScreenShareFrameError('type', `JPEG · ${t('Not supported')}`)
    throw new ScreenShareFrameError('budget', t('Screen share too large. Pause sharing.'))
  }
  if (!doc || typeof doc.createElement !== 'function' || typeof FileCtor !== 'function') {
    throw new ScreenShareFrameError('encode', t('Could not capture the screen. Pause screen sharing to send your message.'))
  }
  const scale = Math.min(1, maxEdge / Math.max(video.videoWidth, video.videoHeight))
  let width = Math.max(1, Math.round(video.videoWidth * scale))
  let height = Math.max(1, Math.round(video.videoHeight * scale))
  const frame = doc.createElement('canvas')
  frame.width = width
  frame.height = height
  const frameCtx = frame.getContext?.('2d')
  if (!frameCtx) throw new ScreenShareFrameError('encode', t('Could not capture the screen. Pause screen sharing to send your message.'))
  frameCtx.drawImage(video, 0, 0, width, height)

  let canvas = frame
  let quality = initialQuality
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const blob = await toBlob(canvas, quality)
    if (!blob) throw new ScreenShareFrameError('encode', t('Could not capture the screen. Pause screen sharing to send your message.'))
    if (blob.size <= budget.allowedBytes) {
      const file = new FileCtor([blob], `screen-share-${Date.now()}.jpg`, { type: 'image/jpeg' })
      markScreenShareFile(file)
      return { file, width, height, quality, size: blob.size }
    }
    if (quality > MIN_QUALITY) {
      quality = Math.max(MIN_QUALITY, quality - 0.08)
      continue
    }
    if (width <= 1 || height <= 1) break
    const out = doc.createElement('canvas')
    width = Math.max(1, Math.floor(width * SCALE_STEP))
    height = Math.max(1, Math.floor(height * SCALE_STEP))
    out.width = width
    out.height = height
    const outCtx = out.getContext?.('2d')
    if (!outCtx) break
    outCtx.drawImage(frame, 0, 0, width, height)
    canvas = out
  }
  throw new ScreenShareFrameError('budget', t('Screen share too large. Pause sharing.'))
}
