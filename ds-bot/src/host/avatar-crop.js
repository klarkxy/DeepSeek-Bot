// A Bot's photo cut out of a larger picture: the square a Bot chose, scaled down and
// encoded small enough for avatar.image. DSH offers no crop to plugins, so PNG and JPEG
// are decoded here, in plain JavaScript.
import jpeg from 'jpeg-js'
import pngjs from 'pngjs'
import { MAX_BYTES } from './avatar.js'

export const SOURCE_MAX_BYTES = 25 * 1024 * 1024
// Decoding runs on the host's one thread; this keeps a picture to about a second.
const SOURCE_MAX_PIXELS = 40_000_000
export const OUTPUT_SIDE = 256
const MIN_SIDE = 16
const JPEG_QUALITIES = [90, 80, 70, 60, 50]

// EXIF orientation 1-8, as a viewer shows the picture: the coordinates a Bot reads off
// the picture it saw only match after it is applied.
function tiffOrientation(tiff) {
  if (tiff.length < 8) return 1
  const little = tiff.toString('latin1', 0, 2) === 'II'
  const u16 = at => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  const u32 = at => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at))
  const ifd = u32(4)
  if (ifd + 2 > tiff.length) return 1
  const count = u16(ifd)
  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12
    if (entry + 12 > tiff.length) break
    if (u16(entry) !== 0x0112) continue
    const value = u16(entry + 8)
    return value >= 1 && value <= 8 ? value : 1
  }
  return 1
}

export function jpegOrientation(bytes) {
  let at = 2
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]
    if (marker === 0xda || marker === 0xd9) break
    const length = bytes.readUInt16BE(at + 2)
    if (marker === 0xe1 && bytes.toString('latin1', at + 4, at + 10) === 'Exif\0\0') {
      return tiffOrientation(bytes.subarray(at + 10, Math.min(bytes.length, at + 2 + length)))
    }
    at += 2 + length
  }
  return 1
}

function decode(bytes, mime) {
  if (mime === 'image/png') {
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    if (width * height > SOURCE_MAX_PIXELS) throw new Error(`The picture is ${width}x${height}; pictures up to ${SOURCE_MAX_PIXELS / 1_000_000} megapixels can be cropped.`)
    const png = pngjs.PNG.sync.read(bytes)
    return { width: png.width, height: png.height, data: png.data, orientation: 1 }
  }
  if (mime === 'image/jpeg') {
    let image
    try {
      image = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true, maxResolutionInMP: SOURCE_MAX_PIXELS / 1_000_000, maxMemoryUsageInMB: 1024 })
    } catch (error) {
      throw new Error(`The JPEG could not be decoded: ${error.message}`)
    }
    return { width: image.width, height: image.height, data: image.data, orientation: jpegOrientation(bytes) }
  }
  const kind = mime.slice('image/'.length).toUpperCase()
  throw new Error(`Only PNG and JPEG pictures can be cropped; this one is ${kind}. Save it as PNG or JPEG first.`)
}

// The picture as it is shown: its size, and where each shown pixel lies in the decoded data.
function shown({ width, height, orientation }) {
  const turned = orientation >= 5
  const at = [
    null,
    (x, y) => [x, y],
    (x, y) => [width - 1 - x, y],
    (x, y) => [width - 1 - x, height - 1 - y],
    (x, y) => [x, height - 1 - y],
    (x, y) => [y, x],
    (x, y) => [y, height - 1 - x],
    (x, y) => [width - 1 - y, height - 1 - x],
    (x, y) => [width - 1 - y, x],
  ][orientation]
  return { width: turned ? height : width, height: turned ? width : height, index: (x, y) => { const [sx, sy] = at(x, y); return (sy * width + sx) * 4 } }
}

const FRACTIONS = ['left', 'top', 'width', 'height']

// The square to keep, in shown pixels. `box` holds the part the Bot chose, as fractions
// of the shown picture; a box that is not square becomes the square around its centre
// that holds all of it, as far as the picture allows. No box keeps the centre square.
export function squareOf(width, height, box) {
  const short = Math.min(width, height)
  const given = FRACTIONS.filter(key => box?.[key] !== undefined && box[key] !== null)
  if (given.length === 0) return { x: Math.floor((width - short) / 2), y: Math.floor((height - short) / 2), side: short }
  if (given.length < FRACTIONS.length) throw new Error('Give all of left, top, width and height, or none of them for the centre square.')
  const [left, top, boxWidth, boxHeight] = FRACTIONS.map(key => Number(box[key]))
  if (![left, top, boxWidth, boxHeight].every(Number.isFinite) || left < 0 || top < 0 || boxWidth <= 0 || boxHeight <= 0 || left + boxWidth > 1.0001 || top + boxHeight > 1.0001) {
    throw new Error('left, top, width and height are fractions of the picture: left and top from 0, width and height above 0, and the part must lie inside the picture.')
  }
  const side = Math.min(short, Math.round(Math.max(boxWidth * width, boxHeight * height)))
  if (side < MIN_SIDE) throw new Error(`That part is under ${MIN_SIDE} pixels across; choose a larger part of the picture.`)
  const clamp = (value, max) => Math.min(Math.max(value, 0), max)
  const x = clamp(Math.round((left + boxWidth / 2) * width - side / 2), width - side)
  const y = clamp(Math.round((top + boxHeight / 2) * height - side / 2), height - side)
  return { x, y, side }
}

// Each output pixel averages the shown pixels it covers, weighted by their alpha so a
// transparent edge does not darken the colours beside it.
function resample(image, view, { x, y, side }, out) {
  const data = Buffer.alloc(out * out * 4)
  const src = image.data
  for (let oy = 0; oy < out; oy += 1) {
    const y0 = y + Math.floor(oy * side / out)
    const y1 = Math.max(y0 + 1, y + Math.floor((oy + 1) * side / out))
    for (let ox = 0; ox < out; ox += 1) {
      const x0 = x + Math.floor(ox * side / out)
      const x1 = Math.max(x0 + 1, x + Math.floor((ox + 1) * side / out))
      let r = 0, g = 0, b = 0, a = 0
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const at = view.index(sx, sy)
          const alpha = src[at + 3]
          r += src[at] * alpha
          g += src[at + 1] * alpha
          b += src[at + 2] * alpha
          a += alpha
        }
      }
      const count = (x1 - x0) * (y1 - y0)
      const to = (oy * out + ox) * 4
      if (a > 0) {
        data[to] = Math.round(r / a)
        data[to + 1] = Math.round(g / a)
        data[to + 2] = Math.round(b / a)
      }
      data[to + 3] = Math.round(a / count)
    }
  }
  return { width: out, height: out, data }
}

function onWhite(image) {
  const data = Buffer.from(image.data)
  for (let at = 0; at < data.length; at += 4) {
    const alpha = data[at + 3] / 255
    for (let channel = 0; channel < 3; channel += 1) data[at + channel] = Math.round(data[at + channel] * alpha + 255 * (1 - alpha))
    data[at + 3] = 255
  }
  return { ...image, data }
}

// PNG keeps transparency; a photo without it, or a PNG over the limit, goes to JPEG.
function encode(image) {
  let transparent = false
  for (let at = 3; at < image.data.length; at += 4) if (image.data[at] < 255) { transparent = true; break }
  if (transparent) {
    const png = pngjs.PNG.sync.write(image)
    if (png.length <= MAX_BYTES) return { bytes: png, mime: 'image/png' }
  }
  const flat = transparent ? onWhite(image) : image
  for (const quality of JPEG_QUALITIES) {
    const bytes = Buffer.from(jpeg.encode(flat, quality).data)
    if (bytes.length <= MAX_BYTES) return { bytes, mime: 'image/jpeg' }
  }
  throw new Error('The cropped photo does not fit in 120 KB.')
}

/**
 * @param {{ bytes: Buffer, mime: string }} source
 * @param {{ left?: number, top?: number, width?: number, height?: number }} [box]
 */
export function cropAvatar(source, box) {
  const image = decode(source.bytes, source.mime)
  const view = shown(image)
  const square = squareOf(view.width, view.height, box)
  const side = Math.min(OUTPUT_SIDE, square.side)
  return { ...encode(resample(image, view, square, side)), picture: { width: view.width, height: view.height }, square, side }
}
