import assert from 'node:assert/strict'
import { test } from 'node:test'
import jpeg from 'jpeg-js'
import pngjs from 'pngjs'
import { cropAvatar, jpegOrientation, squareOf } from '../src/host/avatar-crop.js'
import { MAX_BYTES } from '../src/host/avatar.js'

// An RGBA picture whose left `split` columns are one colour and the rest another.
function halves(width, height, split, left, right) {
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(x < split ? left : right, (y * width + x) * 4)
  }
  return { width, height, data }
}
const RED = [255, 0, 0, 255]
const BLUE = [0, 0, 255, 255]
const CLEAR = [0, 0, 0, 0]

const png = image => ({ bytes: pngjs.PNG.sync.write(image), mime: 'image/png' })
const pixels = ({ bytes, mime }) => (mime === 'image/png' ? pngjs.PNG.sync.read(bytes) : jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true }))
const near = (actual, expected, slack = 24) => expected.every((value, index) => Math.abs(actual[index] - value) <= slack)
const at = (image, x, y) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)]

// A JPEG with an Exif block holding only the orientation tag, written big-endian.
function withOrientation(bytes, orientation) {
  const tiff = Buffer.alloc(26)
  tiff.write('MM', 0, 'latin1')
  tiff.writeUInt16BE(42, 2)
  tiff.writeUInt32BE(8, 4)
  tiff.writeUInt16BE(1, 8)
  tiff.writeUInt16BE(0x0112, 10)
  tiff.writeUInt16BE(3, 12)
  tiff.writeUInt32BE(1, 14)
  tiff.writeUInt16BE(orientation, 18)
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const head = Buffer.from([0xff, 0xe1, 0, 0])
  head.writeUInt16BE(body.length + 2, 2)
  return Buffer.concat([bytes.subarray(0, 2), head, body, bytes.subarray(2)])
}

test('no box keeps the centre square of the picture', () => {
  assert.deepEqual(squareOf(400, 200), { x: 100, y: 0, side: 200 })
  assert.deepEqual(squareOf(200, 401, {}), { x: 0, y: 100, side: 200 })
})

test('a part that is not square becomes the square around its centre, inside the picture', () => {
  // 100x50 at (50, 50): a 100 square centred on (100, 75).
  assert.deepEqual(squareOf(400, 200, { left: 0.125, top: 0.25, width: 0.25, height: 0.25 }), { x: 50, y: 25, side: 100 })
  // Near the corner, the square is moved in rather than cut.
  assert.deepEqual(squareOf(400, 200, { left: 0.9, top: 0.9, width: 0.1, height: 0.1 }), { x: 360, y: 160, side: 40 })
  // Wider than the picture is tall: the square is as large as the picture allows.
  assert.deepEqual(squareOf(400, 200, { left: 0, top: 0, width: 1, height: 0.5 }), { x: 100, y: 0, side: 200 })
})

test('a box needs all four fractions inside the picture and enough pixels', () => {
  assert.throws(() => squareOf(400, 200, { left: 0.1, top: 0.1 }), /all of left, top, width and height/)
  assert.throws(() => squareOf(400, 200, { left: 0.5, top: 0, width: 0.6, height: 0.5 }), /inside the picture/)
  assert.throws(() => squareOf(400, 200, { left: -0.1, top: 0, width: 0.5, height: 0.5 }), /fractions/)
  assert.throws(() => squareOf(400, 200, { left: 0, top: 0, width: 0.01, height: 0.01 }), /under 16 pixels/)
})

test('the part a Bot chose is what the photo shows, scaled to at most 256 pixels', () => {
  const left = cropAvatar(png(halves(800, 400, 400, RED, BLUE)), { left: 0, top: 0, width: 0.5, height: 1 })
  assert.deepEqual(left.square, { x: 0, y: 0, side: 400 })
  assert.equal(left.side, 256)
  assert.equal(left.mime, 'image/jpeg')
  const image = pixels(left)
  assert.deepEqual([image.width, image.height], [256, 256])
  assert.ok(near(at(image, 0, 0), RED) && near(at(image, 255, 255), RED))
  // A small picture is not enlarged.
  const small = cropAvatar(png(halves(100, 60, 50, RED, BLUE)))
  assert.equal(small.side, 60)
})

test('transparency stays in a PNG photo', () => {
  const cropped = cropAvatar(png(halves(300, 300, 150, CLEAR, BLUE)))
  assert.equal(cropped.mime, 'image/png')
  const image = pixels(cropped)
  assert.equal(at(image, 0, 0)[3], 0)
  assert.deepEqual(at(image, 255, 0), BLUE)
  assert.ok(cropped.bytes.length <= MAX_BYTES)
})

test('a JPEG is cropped as it is shown, after its Exif orientation', () => {
  // Stored 300x100, red on the left third; orientation 6 shows it turned clockwise,
  // 100x300 with the red third on top.
  const stored = Buffer.from(jpeg.encode(halves(300, 100, 100, RED, BLUE), 95).data)
  const turned = withOrientation(stored, 6)
  assert.equal(jpegOrientation(turned), 6)
  assert.equal(jpegOrientation(stored), 1)
  const top = cropAvatar({ bytes: turned, mime: 'image/jpeg' }, { left: 0, top: 0, width: 1, height: 1 / 3 })
  assert.deepEqual(top.picture, { width: 100, height: 300 })
  const image = pixels(top)
  assert.ok(near(at(image, 50, 50), RED), String(at(image, 50, 50)))
  const bottom = pixels(cropAvatar({ bytes: turned, mime: 'image/jpeg' }, { left: 0, top: 2 / 3, width: 1, height: 1 / 3 }))
  assert.ok(near(at(bottom, 50, 50), BLUE), String(at(bottom, 50, 50)))
})

test('WebP and GIF pictures are refused with what to do instead', () => {
  assert.throws(() => cropAvatar({ bytes: Buffer.from('GIF89a'), mime: 'image/gif' }), /Only PNG and JPEG pictures can be cropped; this one is GIF/)
})
