import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  captureScreenShareFrame,
  hasScreenShareFile,
  isScreenShareFile,
  markScreenShareFile,
  screenShareFrameBudget,
  ScreenShareFrameError,
} from '../ui/src/screen-share-frame.js'

function makeDocument(sizes) {
  const doc = { sizes: [...sizes], blobCalls: [], drawCalls: [], canvases: [] }
  class FakeCanvas {
    constructor() { this.width = 0; this.height = 0; doc.canvases.push(this) }
    getContext() { return { drawImage: (...args) => { doc.drawCalls.push(args) } } }
    toBlob(callback, type, quality) {
      doc.blobCalls.push({ width: this.width, height: this.height, type, quality })
      const size = doc.sizes.shift()
      callback(size === undefined ? null : { size })
    }
  }
  doc.createElement = (tag) => (tag === 'canvas' ? new FakeCanvas() : {})
  return doc
}

class FakeFile {
  constructor(parts, name, options) {
    this.name = name
    this.type = options?.type
    this.size = parts[0].size
  }
}

const baseLimits = () => ({
  maxImageBytes: 1024 * 1024,
  maxMessageImageBytes: 1024 * 1024,
  maxBatchBytes: 1024 * 1024,
  maxImagesPerMessage: 4,
  imageTypes: new Set(['image/jpeg']),
})

test('screenShareFrameBudget accounts for image count, total image bytes and base64 batch cost', () => {
  assert.deepEqual(screenShareFrameBudget(baseLimits(), []), { ok: true, allowedBytes: 786432 })
  assert.equal(screenShareFrameBudget({ ...baseLimits(), maxImageBytes: 500 }, []).allowedBytes, 500)

  const withImage = screenShareFrameBudget({ ...baseLimits(), maxImageBytes: 1000000, maxMessageImageBytes: 1000 }, [{ isImage: true, size: 600 }])
  assert.equal(withImage.ok, true)
  assert.equal(withImage.allowedBytes, 400)

  const count = screenShareFrameBudget({ ...baseLimits(), maxImagesPerMessage: 1 }, [{ isImage: true, size: 10 }])
  assert.equal(count.ok, false)
  assert.equal(count.reason, 'count')

  assert.equal(screenShareFrameBudget({ ...baseLimits(), imageTypes: new Set(['image/png']) }, []).reason, 'type')
  assert.equal(screenShareFrameBudget({ ...baseLimits(), maxBatchBytes: 0 }, []).ok, false)
})

test('screenShareFrameBudget charges non-image attachments at their raw size', () => {
  const limits = { ...baseLimits(), maxImageBytes: 1_000_000, maxMessageImageBytes: 1_000_000, maxBatchBytes: 1_000_000 }
  const nonImage = screenShareFrameBudget(limits, [{ isImage: false, size: 800_000 }])
  assert.equal(nonImage.ok, true)
  assert.equal(nonImage.allowedBytes, 150_000)
  const mixed = screenShareFrameBudget(limits, [{ isImage: true, size: 600 }, { isImage: false, size: 800_000 }])
  assert.equal(mixed.ok, true)
  assert.equal(mixed.allowedBytes, 149_400)
})

test('captureScreenShareFrame draws one frame at max 1920 and returns a marked JPEG File', async () => {
  const doc = makeDocument([100])
  const video = { readyState: 2, videoWidth: 3840, videoHeight: 2160 }
  const shot = await captureScreenShareFrame({ video, limits: baseLimits(), document: doc, File: FakeFile })
  assert.equal(doc.blobCalls.length, 1)
  assert.equal(doc.blobCalls[0].quality, 0.82)
  assert.equal(doc.blobCalls[0].type, 'image/jpeg')
  assert.equal(doc.canvases[0].width, 1920)
  assert.equal(doc.canvases[0].height, 1080)
  assert.equal(shot.width, 1920)
  assert.equal(shot.height, 1080)
  assert.equal(shot.file.type, 'image/jpeg')
  assert.match(shot.file.name, /^screen-share-.+\.jpg$/)
  assert.equal(isScreenShareFile(shot.file), true)
  assert.equal(hasScreenShareFile([{ file: shot.file }]), true)
  assert.equal(isScreenShareFile(new FakeFile(['x'], 'other.jpg', { type: 'image/jpeg' })), false)
})

test('captureScreenShareFrame rejects not-ready video, encode failure and count/budget clearly', async () => {
  const doc = makeDocument([])
  await assert.rejects(
    captureScreenShareFrame({ video: { readyState: 2, videoWidth: 10, videoHeight: 10 }, limits: { ...baseLimits(), imageTypes: new Set(['image/png']) }, document: doc, File: FakeFile }),
    error => error.code === 'type' && /JPEG/.test(error.message) && !/too large/.test(error.message),
  )
  await assert.rejects(
    captureScreenShareFrame({ video: { readyState: 1, videoWidth: 10, videoHeight: 10 }, limits: baseLimits(), document: doc, File: FakeFile }),
    error => error instanceof ScreenShareFrameError && error.code === 'not-ready' && /Pause screen sharing/.test(error.message),
  )
  await assert.rejects(
    captureScreenShareFrame({ video: { readyState: 2, videoWidth: 10, videoHeight: 10 }, limits: baseLimits(), document: makeDocument([undefined]), File: FakeFile }),
    error => error.code === 'encode',
  )
  await assert.rejects(
    captureScreenShareFrame({ video: { readyState: 2, videoWidth: 10, videoHeight: 10 }, limits: baseLimits(), existingItems: [{ isImage: true, size: 1 }, { isImage: true, size: 1 }, { isImage: true, size: 1 }, { isImage: true, size: 1 }], document: doc, File: FakeFile }),
    error => error.code === 'count',
  )
  await assert.rejects(
    captureScreenShareFrame({ video: { readyState: 2, videoWidth: 10, videoHeight: 10 }, limits: { ...baseLimits(), maxImageBytes: 10 }, document: makeDocument([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]), File: FakeFile }),
    error => error.code === 'budget',
  )
})

test('captureScreenShareFrame lowers quality on the same frame before giving up', async () => {
  const doc = makeDocument([200, 100])
  const video = { readyState: 2, videoWidth: 800, videoHeight: 600 }
  const shot = await captureScreenShareFrame({ video, limits: { ...baseLimits(), maxImageBytes: 150 }, document: doc, File: FakeFile })
  assert.equal(doc.blobCalls.length, 2)
  assert.equal(doc.blobCalls[0].quality, 0.82)
  assert.ok(doc.blobCalls[1].quality < doc.blobCalls[0].quality)
  assert.equal(doc.drawCalls.length, 1, 'the same frame is drawn once and re-encoded')
  assert.equal(shot.size, 100)
})

test('screen share file marks are in-memory WeakSet and not based on names', () => {
  const file = new FakeFile(['x'], 'screen-share-anything.jpg', { type: 'image/jpeg' })
  assert.equal(isScreenShareFile(file), false)
  markScreenShareFile(file)
  assert.equal(isScreenShareFile(file), true)
  assert.equal(hasScreenShareFile([{ file }]), true)
  assert.equal(hasScreenShareFile([{ file: new FakeFile(['x'], 'screen-share-1.jpg', { type: 'image/jpeg' }) }]), false)
})

test('tight budgets reach smaller resolutions without repeating the quality ladder', async () => {
  const doc = makeDocument([...Array(10).fill(200), 100])
  const video = { readyState: 2, videoWidth: 1920, videoHeight: 1080 }
  const shot = await captureScreenShareFrame({ video, limits: { ...baseLimits(), maxImageBytes: 150 }, document: doc, File: FakeFile })
  assert.ok(shot.width < 1920 * 0.64)
  assert.equal(shot.size, 100)
  assert.equal(doc.blobCalls[7].quality, doc.blobCalls[6].quality)
  assert.ok(doc.drawCalls.slice(1).every(([source]) => source === doc.canvases[0]))
})
