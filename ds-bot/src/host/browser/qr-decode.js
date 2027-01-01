// Pure-JS QR code decoder (ISO/IEC 18004, Versions 1–20, EC levels L/M/Q/H)
// for blind 2FA otpauth:// QR extraction inside the browser worker.
// Uses only pngjs and jpeg-js already present in ds-bot/package.json.
import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'

// GF(256) arithmetic with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D).
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]
}

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]])
const gfDiv = (a, b) => {
  if (b === 0) throw new Error('GF divide by zero')
  if (a === 0) return 0
  return GF_EXP[(GF_LOG[a] - GF_LOG[b] + 255) % 255]
}

function evalPoly(poly, x) {
  let y = 0
  for (let i = 0; i < poly.length; i += 1) {
    y = gfMul(y, x) ^ poly[i]
  }
  return y
}

// Reed-Solomon decoder (Berlekamp-Massey + Chien search + Forney) over GF(256).
// Mutates `codewords` in place; returns true if error-free or successfully corrected.
function rsDecode(codewords, ecCount) {
  const n = codewords.length
  const syndromes = new Uint8Array(ecCount)
  let hasError = false
  for (let i = 0; i < ecCount; i += 1) {
    const s = evalPoly(codewords, GF_EXP[i])
    syndromes[i] = s
    if (s !== 0) hasError = true
  }
  if (!hasError) return true

  // Berlekamp-Massey: C(x) = 1 + c1*x + ... + cL*x^L (index = degree).
  let C = new Uint8Array([1])
  let B = new Uint8Array([1])
  let L = 0
  let m = 1
  let b = 1

  for (let r = 0; r < ecCount; r += 1) {
    let d = syndromes[r]
    for (let i = 1; i <= L; i += 1) {
      d ^= gfMul(C[i], syndromes[r - i])
    }
    if (d === 0) {
      m += 1
    } else {
      const T = C.slice()
      const coeff = gfDiv(d, b)
      const needed = Math.max(C.length, B.length + m)
      if (C.length < needed) {
        const grown = new Uint8Array(needed)
        grown.set(C)
        C = grown
      }
      for (let i = 0; i < B.length; i += 1) {
        C[i + m] ^= gfMul(coeff, B[i])
      }
      if (2 * L <= r) {
        L = r + 1 - L
        B = T
        b = d
        m = 1
      } else {
        m += 1
      }
    }
  }

  if (L === 0 || L > Math.floor(ecCount / 2)) return false

  // Chien search: roots of C(x) are X_k^{-1} = alpha^{-pos} = alpha^{255 - pos}.
  const errorPositions = []
  for (let pos = 0; pos < n; pos += 1) {
    const xInv = GF_EXP[(255 - pos) % 255]
    let sum = C[0]
    let xPow = xInv
    for (let i = 1; i <= L; i += 1) {
      sum ^= gfMul(C[i], xPow)
      xPow = gfMul(xPow, xInv)
    }
    if (sum === 0) errorPositions.push(pos)
  }
  if (errorPositions.length !== L) return false

  // Error evaluator Omega(x) = (S(x) * C(x)) mod x^ecCount (index = degree).
  const omega = new Uint8Array(ecCount)
  for (let i = 0; i < ecCount; i += 1) {
    let acc = 0
    for (let j = 0; j <= Math.min(i, L); j += 1) {
      acc ^= gfMul(C[j], syndromes[i - j])
    }
    omega[i] = acc
  }

  // Forney algorithm: e_k = X_k * Omega(X_k^{-1}) / C'(X_k^{-1}) (for first consecutive root = 0).
  for (const pos of errorPositions) {
    const x = GF_EXP[pos % 255]
    const xInv = GF_EXP[(255 - pos) % 255]
    let num = 0
    let xPow = 1
    for (let i = 0; i < ecCount; i += 1) {
      num ^= gfMul(omega[i], xPow)
      xPow = gfMul(xPow, xInv)
    }
    // Formal derivative in GF(2^m): odd-degree terms drop exponent by 1.
    let den = 0
    let xInv2Pow = 1
    const xInv2 = gfMul(xInv, xInv)
    for (let i = 1; i <= L; i += 2) {
      den ^= gfMul(C[i], xInv2Pow)
      xInv2Pow = gfMul(xInv2Pow, xInv2)
    }
    if (den === 0) return false
    const mag = gfMul(x, gfDiv(num, den))
    codewords[n - 1 - pos] ^= mag
  }

  // Verify syndromes are now zero.
  for (let i = 0; i < ecCount; i += 1) {
    if (evalPoly(codewords, GF_EXP[i]) !== 0) return false
  }
  return true
}

// Alignment pattern center coordinates (ISO/IEC 18004 Table E.1), versions 1–20.
const ALIGNMENT_CENTERS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
]

// EC block table (ISO/IEC 18004 Table 9) for Versions 1–20.
// Indexed by [version][ecIndex] where ecIndex: 0=M, 1=L, 2=H, 3=Q (matching format info 2-bit EC code).
// Entry shape: [ecPerBlock, count1, data1, count2, data2].
const EC_BLOCKS = [
  null,
  // V1
  [[10, 1, 16], [7, 1, 19], [17, 1, 9], [13, 1, 13]],
  // V2
  [[16, 1, 28], [10, 1, 34], [28, 1, 16], [22, 1, 22]],
  // V3
  [[26, 1, 44], [15, 1, 55], [22, 2, 13], [18, 2, 17]],
  // V4
  [[18, 2, 32], [20, 1, 80], [16, 4, 9], [26, 2, 24]],
  // V5
  [[24, 2, 43], [26, 1, 108], [22, 2, 11, 2, 12], [18, 2, 15, 2, 16]],
  // V6
  [[16, 4, 27], [18, 2, 68], [28, 4, 15], [24, 4, 19]],
  // V7
  [[18, 4, 31], [20, 2, 78], [26, 4, 13, 1, 14], [18, 2, 14, 4, 15]],
  // V8
  [[22, 2, 38, 2, 39], [24, 2, 97], [26, 4, 14, 2, 15], [22, 4, 18, 2, 19]],
  // V9
  [[22, 3, 36, 2, 37], [30, 2, 116], [24, 4, 12, 4, 13], [20, 4, 16, 4, 17]],
  // V10
  [[26, 4, 43, 1, 44], [18, 2, 68, 2, 69], [28, 6, 15, 2, 16], [24, 6, 19, 2, 20]],
  // V11
  [[30, 1, 50, 4, 51], [20, 4, 81], [24, 3, 12, 8, 13], [28, 4, 22, 4, 23]],
  // V12
  [[22, 6, 36, 2, 37], [24, 2, 92, 2, 93], [28, 7, 14, 4, 15], [26, 4, 20, 6, 21]],
  // V13
  [[22, 8, 37, 1, 38], [26, 4, 107], [22, 12, 11, 4, 12], [24, 8, 20, 4, 21]],
  // V14
  [[24, 4, 40, 5, 41], [30, 3, 115, 1, 116], [24, 11, 12, 5, 13], [20, 11, 16, 5, 17]],
  // V15
  [[24, 5, 41, 5, 42], [22, 5, 87, 1, 88], [24, 11, 12, 7, 13], [30, 5, 24, 7, 25]],
  // V16
  [[28, 7, 45, 3, 46], [24, 5, 98, 1, 99], [30, 3, 15, 13, 16], [24, 15, 19, 2, 20]],
  // V17
  [[28, 10, 46, 1, 47], [28, 1, 107, 5, 108], [28, 2, 14, 17, 15], [28, 1, 22, 15, 23]],
  // V18
  [[26, 9, 43, 4, 44], [30, 5, 120, 1, 121], [28, 2, 14, 19, 15], [28, 17, 22, 1, 23]],
  // V19
  [[26, 3, 44, 11, 45], [28, 3, 113, 4, 114], [26, 9, 13, 16, 14], [26, 17, 21, 4, 22]],
  // V20
  [[26, 3, 41, 13, 42], [28, 3, 107, 5, 108], [28, 15, 15, 10, 16], [30, 15, 24, 5, 25]],
]

const FORMAT_CODEWORDS = Array.from({ length: 32 }, (_, d) => {
  let b = d << 10
  for (let i = 4; i >= 0; i -= 1) {
    if (b & (1 << (i + 10))) b ^= 0x537 << i
  }
  return ((d << 10) | b) ^ 0x5412
})

const VERSION_CODEWORDS = Array.from({ length: 41 }, (_, v) => {
  if (v < 7) return 0
  let b = v << 12
  for (let i = 5; i >= 0; i -= 1) {
    if (b & (1 << (i + 12))) b ^= 0x1f25 << i
  }
  return (v << 12) | b
})

function popcount(n) {
  let v = n >>> 0
  let c = 0
  while (v) {
    v &= v - 1
    c += 1
  }
  return c
}

function decodeFormatInfo(bits1, bits2) {
  let bestDist = Infinity
  let bestData = -1
  for (let d = 0; d < 32; d += 1) {
    const cw = FORMAT_CODEWORDS[d]
    const d1 = popcount(bits1 ^ cw)
    const d2 = popcount(bits2 ^ cw)
    const dist = Math.min(d1, d2)
    if (dist < bestDist) {
      bestDist = dist
      bestData = d
    }
  }
  if (bestDist > 3 || bestData < 0) return null
  return {
    ecLevel: (bestData >> 3) & 3, // 0=M, 1=L, 2=H, 3=Q
    mask: bestData & 7,
  }
}

function decodeVersionInfo(bits1, bits2) {
  let bestDist = Infinity
  let bestVersion = -1
  for (let v = 7; v <= 20; v += 1) {
    const cw = VERSION_CODEWORDS[v]
    const dist = Math.min(popcount(bits1 ^ cw), popcount(bits2 ^ cw))
    if (dist < bestDist) {
      bestDist = dist
      bestVersion = v
    }
  }
  return bestDist <= 3 ? bestVersion : -1
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

function buildFunctionMask(version, dim) {
  const fn = new Uint8Array(dim * dim)
  const markRect = (r0, c0, h, w) => {
    for (let r = Math.max(0, r0); r < Math.min(dim, r0 + h); r += 1) {
      for (let c = Math.max(0, c0); c < Math.min(dim, c0 + w); c += 1) {
        fn[r * dim + c] = 1
      }
    }
  }
  // Finder patterns + separators + format info areas
  markRect(0, 0, 9, 9)
  markRect(0, dim - 8, 9, 8)
  markRect(dim - 8, 0, 8, 9)
  // Timing patterns
  markRect(6, 0, 1, dim)
  markRect(0, 6, dim, 1)
  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] ?? []
  for (const r of centers) {
    for (const c of centers) {
      const inTL = r <= 8 && c <= 8
      const inTR = r <= 8 && c >= dim - 9
      const inBL = r >= dim - 9 && c <= 8
      if (inTL || inTR || inBL) continue
      markRect(r - 2, c - 2, 5, 5)
    }
  }
  // Version information regions
  if (version >= 7) {
    markRect(0, dim - 11, 6, 3)
    markRect(dim - 11, 0, 3, 6)
  }
  return fn
}

const ALPHANUMERIC_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'

function decodeDataBits(bytes, version) {
  let bitPos = 0
  const totalBits = bytes.length * 8
  const readBits = count => {
    if (bitPos + count > totalBits) return -1
    let val = 0
    for (let i = 0; i < count; i += 1) {
      const byteIdx = bitPos >> 3
      const bitIdx = 7 - (bitPos & 7)
      val = (val << 1) | ((bytes[byteIdx] >> bitIdx) & 1)
      bitPos += 1
    }
    return val
  }

  const countBits = (mode) => {
    const tier = version <= 9 ? 0 : version <= 26 ? 1 : 2
    if (mode === 1) return [10, 12, 14][tier]
    if (mode === 2) return [9, 11, 13][tier]
    if (mode === 4) return [8, 16, 16][tier]
    if (mode === 8) return [8, 10, 12][tier]
    return 0
  }

  const outBytes = []
  const pushAscii = str => {
    for (let i = 0; i < str.length; i += 1) outBytes.push(str.charCodeAt(i))
  }

  while (bitPos + 4 <= totalBits) {
    const mode = readBits(4)
    if (mode === 0) break // Terminator
    if (mode === 7) {
      // ECI mode: read 1, 2, or 3 byte assignment number and continue.
      const first = readBits(8)
      if (first < 0) return null
      if ((first & 0x80) !== 0) {
        if ((first & 0x40) === 0) {
          if (readBits(8) < 0) return null
        } else if ((first & 0x20) === 0) {
          if (readBits(16) < 0) return null
        } else {
          return null
        }
      }
      continue
    }
    if (mode === 1) {
      // Numeric
      let count = readBits(countBits(1))
      if (count < 0) return null
      while (count >= 3) {
        const v = readBits(10)
        if (v < 0 || v >= 1000) return null
        pushAscii(String(v).padStart(3, '0'))
        count -= 3
      }
      if (count === 2) {
        const v = readBits(7)
        if (v < 0 || v >= 100) return null
        pushAscii(String(v).padStart(2, '0'))
      } else if (count === 1) {
        const v = readBits(4)
        if (v < 0 || v >= 10) return null
        pushAscii(String(v))
      }
      continue
    }
    if (mode === 2) {
      // Alphanumeric
      let count = readBits(countBits(2))
      if (count < 0) return null
      while (count >= 2) {
        const v = readBits(11)
        if (v < 0 || v >= 2025) return null
        pushAscii(ALPHANUMERIC_CHARS[Math.floor(v / 45)] + ALPHANUMERIC_CHARS[v % 45])
        count -= 2
      }
      if (count === 1) {
        const v = readBits(6)
        if (v < 0 || v >= 45) return null
        pushAscii(ALPHANUMERIC_CHARS[v])
      }
      continue
    }
    if (mode === 4) {
      // Byte mode (UTF-8 / ISO-8859-1)
      const count = readBits(countBits(4))
      if (count < 0) return null
      for (let i = 0; i < count; i += 1) {
        const b = readBits(8)
        if (b < 0) return null
        outBytes.push(b)
      }
      continue
    }
    // Unsupported mode (e.g. Kanji / structured append)
    return null
  }

  return Buffer.from(outBytes).toString('utf8')
}

export function decodeQrMatrix(matrix, dim) {
  const version = Math.round((dim - 17) / 4)
  if (version < 1 || version > 20 || 4 * version + 17 !== dim) return null
  const at = (r, c) => (matrix[r * dim + c] ? 1 : 0)

  // Read both copies of 15-bit format info.
  let fmt1 = 0
  for (let c = 0; c <= 5; c += 1) fmt1 = (fmt1 << 1) | at(8, c)
  fmt1 = (fmt1 << 1) | at(8, 7)
  fmt1 = (fmt1 << 1) | at(8, 8)
  fmt1 = (fmt1 << 1) | at(7, 8)
  for (let r = 5; r >= 0; r -= 1) fmt1 = (fmt1 << 1) | at(r, 8)

  let fmt2 = 0
  for (let r = dim - 1; r >= dim - 7; r -= 1) fmt2 = (fmt2 << 1) | at(r, 8)
  for (let c = dim - 8; c < dim; c += 1) fmt2 = (fmt2 << 1) | at(8, c)

  const format = decodeFormatInfo(fmt1, fmt2)
  if (!format) return null

  const ecSpec = EC_BLOCKS[version]?.[format.ecLevel]
  if (!ecSpec) return null

  const fnMask = buildFunctionMask(version, dim)
  const rawCodewords = []
  let currentByte = 0
  let bitCount = 0
  let upward = true

  for (let col = dim - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1 // Skip vertical timing pattern column
    for (let step = 0; step < dim; step += 1) {
      const row = upward ? dim - 1 - step : step
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc
        if (fnMask[row * dim + c]) continue
        let bit = at(row, c)
        if (maskBit(format.mask, row, c)) bit ^= 1
        currentByte = (currentByte << 1) | bit
        bitCount += 1
        if (bitCount === 8) {
          rawCodewords.push(currentByte)
          currentByte = 0
          bitCount = 0
        }
      }
    }
    upward = !upward
  }

  // Build block layout from EC_BLOCKS table.
  const ecPerBlock = ecSpec[0]
  const blocks = []
  for (let i = 1; i < ecSpec.length; i += 2) {
    const count = ecSpec[i]
    const dataLen = ecSpec[i + 1]
    for (let k = 0; k < count; k += 1) {
      blocks.push({ dataLen, codewords: new Uint8Array(dataLen + ecPerBlock) })
    }
  }

  const totalExpected = blocks.reduce((sum, blk) => sum + blk.codewords.length, 0)
  if (rawCodewords.length < totalExpected) return null

  // De-interleave data codewords across blocks.
  const maxDataLen = Math.max(...blocks.map(b => b.dataLen))
  let idx = 0
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of blocks) {
      if (i < blk.dataLen) blk.codewords[i] = rawCodewords[idx++]
    }
  }
  // De-interleave EC codewords across blocks.
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const blk of blocks) {
      blk.codewords[blk.dataLen + i] = rawCodewords[idx++]
    }
  }

  // Error-correct each block and concatenate data codewords.
  const totalData = blocks.reduce((sum, blk) => sum + blk.dataLen, 0)
  const data = new Uint8Array(totalData)
  let offset = 0
  for (const blk of blocks) {
    if (!rsDecode(blk.codewords, ecPerBlock)) return null
    data.set(blk.codewords.subarray(0, blk.dataLen), offset)
    offset += blk.dataLen
  }

  return decodeDataBits(data, version)
}

// Convert RGBA image into a padded binary grid (1 = dark, 0 = light) using Otsu threshold.
function binarizeRgba(width, height, data, { pad = 4, invert = false } = {}) {
  const pw = width + pad * 2
  const ph = height + pad * 2
  const gray = new Uint8Array(width * height)
  const hist = new Uint32Array(256)
  for (let i = 0, p = 0; i < width * height; i += 1, p += 4) {
    const a = data[p + 3] / 255
    const r = data[p] * a + 255 * (1 - a)
    const g = data[p + 1] * a + 255 * (1 - a)
    const b = data[p + 2] * a + 255 * (1 - a)
    const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b)
    gray[i] = lum
    hist[lum] += 1
  }

  // Otsu global threshold
  const total = width * height
  let sum = 0
  for (let t = 0; t < 256; t += 1) sum += t * hist[t]
  let sumB = 0
  let wB = 0
  let maxVar = -1
  let threshold = 128
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t]
    if (wB === 0) continue
    const wF = total - wB
    if (wF === 0) break
    sumB += t * hist[t]
    const mB = sumB / wB
    const mF = (sum - sumB) / wF
    const between = wB * wF * (mB - mF) * (mB - mF)
    if (between > maxVar) {
      maxVar = between
      threshold = t
    }
  }

  const bits = new Uint8Array(pw * ph)
  for (let y = 0; y < height; y += 1) {
    const rowOff = (y + pad) * pw + pad
    const srcOff = y * width
    for (let x = 0; x < width; x += 1) {
      const dark = gray[srcOff + x] <= threshold
      bits[rowOff + x] = (invert ? !dark : dark) ? 1 : 0
    }
  }
  return { width: pw, height: ph, bits }
}

function isFinderRatio(counts) {
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
  if (total < 7) return false
  const unit = total / 7
  const tol = unit * 0.55
  return Math.abs(counts[0] - unit) <= tol
    && Math.abs(counts[1] - unit) <= tol
    && Math.abs(counts[2] - 3 * unit) <= 3 * tol
    && Math.abs(counts[3] - unit) <= tol
    && Math.abs(counts[4] - unit) <= tol
}

function crossCheckVertical(bits, w, h, startY, centerX, maxCount, origTotal) {
  const counts = [0, 0, 0, 0, 0]
  let y = startY
  while (y >= 0 && bits[y * w + centerX]) { counts[2] += 1; y -= 1 }
  if (y < 0) return null
  while (y >= 0 && !bits[y * w + centerX] && counts[1] <= maxCount) { counts[1] += 1; y -= 1 }
  if (y < 0 || counts[1] > maxCount) return null
  while (y >= 0 && bits[y * w + centerX] && counts[0] <= maxCount) { counts[0] += 1; y -= 1 }
  if (counts[0] > maxCount) return null

  y = startY + 1
  while (y < h && bits[y * w + centerX]) { counts[2] += 1; y += 1 }
  if (y === h) return null
  while (y < h && !bits[y * w + centerX] && counts[3] <= maxCount) { counts[3] += 1; y += 1 }
  if (y === h || counts[3] > maxCount) return null
  while (y < h && bits[y * w + centerX] && counts[4] <= maxCount) { counts[4] += 1; y += 1 }
  if (counts[4] > maxCount) return null

  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
  if (Math.abs(total - origTotal) > origTotal * 0.4) return null
  if (!isFinderRatio(counts)) return null
  const centerY = y - counts[4] - counts[3] - counts[2] / 2
  return { centerY, total }
}

function crossCheckHorizontal(bits, w, h, centerY, startX, maxCount, origTotal) {
  const counts = [0, 0, 0, 0, 0]
  const rowOff = centerY * w
  let x = startX
  while (x >= 0 && bits[rowOff + x]) { counts[2] += 1; x -= 1 }
  if (x < 0) return null
  while (x >= 0 && !bits[rowOff + x] && counts[1] <= maxCount) { counts[1] += 1; x -= 1 }
  if (x < 0 || counts[1] > maxCount) return null
  while (x >= 0 && bits[rowOff + x] && counts[0] <= maxCount) { counts[0] += 1; x -= 1 }
  if (counts[0] > maxCount) return null

  x = startX + 1
  while (x < w && bits[rowOff + x]) { counts[2] += 1; x += 1 }
  if (x === w) return null
  while (x < w && !bits[rowOff + x] && counts[3] <= maxCount) { counts[3] += 1; x += 1 }
  if (x === w || counts[3] > maxCount) return null
  while (x < w && bits[rowOff + x] && counts[4] <= maxCount) { counts[4] += 1; x += 1 }
  if (counts[4] > maxCount) return null

  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
  if (Math.abs(total - origTotal) > origTotal * 0.4) return null
  if (!isFinderRatio(counts)) return null
  const centerX = x - counts[4] - counts[3] - counts[2] / 2
  return { centerX, total }
}

function findFinderPatterns(grid) {
  const { width: w, height: h, bits } = grid
  const candidates = []
  const rowSkip = Math.max(1, Math.min(3, Math.floor(h / 180)))

  const recordCandidate = (cx, cy, modSize) => {
    for (const entry of candidates) {
      if (Math.abs(cx - entry.x) <= Math.max(modSize, entry.modSize) * 1.5
        && Math.abs(cy - entry.y) <= Math.max(modSize, entry.modSize) * 1.5
        && Math.abs(modSize - entry.modSize) <= Math.max(1, entry.modSize * 0.5)) {
        const n = entry.count + 1
        entry.x = (entry.x * entry.count + cx) / n
        entry.y = (entry.y * entry.count + cy) / n
        entry.modSize = (entry.modSize * entry.count + modSize) / n
        entry.count = n
        return
      }
    }
    // Bound the per-scanline linear matching cost on noisy or patterned pages.
    if (candidates.length < 256) candidates.push({ x: cx, y: cy, modSize, count: 1 })
  }

  for (let y = 0; y < h; y += rowSkip) {
    const counts = [0, 0, 0, 0, 0]
    let state = 0
    const rowOff = y * w
    for (let x = 0; x < w; x += 1) {
      const dark = bits[rowOff + x] === 1
      if (dark) {
        if ((state & 1) === 1) state += 1
        counts[state] += 1
      } else {
        if ((state & 1) === 0) {
          if (state === 4) {
            if (isFinderRatio(counts)) {
              const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
              const cx0 = x - counts[4] - counts[3] - counts[2] / 2
              const v = crossCheckVertical(bits, w, h, y, Math.floor(cx0), counts[2], total)
              if (v) {
                const h2 = crossCheckHorizontal(bits, w, h, Math.floor(v.centerY), Math.floor(cx0), counts[2], v.total)
                if (h2) {
                  recordCandidate(h2.centerX, v.centerY, (total + v.total + h2.total) / 21)
                }
              }
            }
            counts[0] = counts[2]
            counts[1] = counts[3]
            counts[2] = counts[4]
            counts[3] = 1
            counts[4] = 0
            state = 3
          } else {
            state += 1
            counts[state] += 1
          }
        } else {
          counts[state] += 1
        }
      }
    }
    if (state === 4 && isFinderRatio(counts)) {
      const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
      const cx0 = w - counts[4] - counts[3] - counts[2] / 2
      const v = crossCheckVertical(bits, w, h, y, Math.floor(cx0), counts[2], total)
      if (v) {
        const h2 = crossCheckHorizontal(bits, w, h, Math.floor(v.centerY), Math.floor(cx0), counts[2], v.total)
        if (h2) {
          recordCandidate(h2.centerX, v.centerY, (total + v.total + h2.total) / 21)
        }
      }
    }
  }

  candidates.sort((a, b) => b.count - a.count)
  return candidates.slice(0, 12)
}

function orderFinderTriplet(a, b, c) {
  const dist2 = (p, q) => (p.x - q.x) ** 2 + (p.y - q.y) ** 2
  const dAB = dist2(a, b)
  const dBC = dist2(b, c)
  const dCA = dist2(c, a)
  let tl
  let p1
  let p2
  if (dBC >= dAB && dBC >= dCA) {
    tl = a; p1 = b; p2 = c
  } else if (dCA >= dAB && dCA >= dBC) {
    tl = b; p1 = a; p2 = c
  } else {
    tl = c; p1 = a; p2 = b
  }
  // In screen coords (x right, y down): (TR - TL) x (BL - TL) > 0.
  const cross = (p1.x - tl.x) * (p2.y - tl.y) - (p1.y - tl.y) * (p2.x - tl.x)
  const tr = cross > 0 ? p1 : p2
  const bl = cross > 0 ? p2 : p1
  return { tl, tr, bl }
}

function sampleMatrixAffine(grid, tl, tr, bl, dim) {
  const { width: w, height: h, bits } = grid
  const span = dim - 7
  const ux = (tr.x - tl.x) / span
  const uy = (tr.y - tl.y) / span
  const vx = (bl.x - tl.x) / span
  const vy = (bl.y - tl.y) / span
  const ox = tl.x - 3 * ux - 3 * vx
  const oy = tl.y - 3 * uy - 3 * vy

  const matrix = new Uint8Array(dim * dim)
  for (let r = 0; r < dim; r += 1) {
    for (let c = 0; c < dim; c += 1) {
      const px = Math.round(ox + c * ux + r * vx)
      const py = Math.round(oy + c * uy + r * vy)
      if (px >= 0 && px < w && py >= 0 && py < h) {
        matrix[r * dim + c] = bits[py * w + px]
      }
    }
  }
  return matrix
}

function tryDecodeFromTriplet(grid, a, b, c) {
  const { tl, tr, bl } = orderFinderTriplet(a, b, c)
  const dTop = Math.hypot(tr.x - tl.x, tr.y - tl.y)
  const dLeft = Math.hypot(bl.x - tl.x, bl.y - tl.y)
  if (dTop < 10 || dLeft < 10) return null
  if (Math.abs(dTop - dLeft) / Math.max(dTop, dLeft) > 0.25) return null
  // Check right-angle geometry (dot product close to 0).
  const dot = ((tr.x - tl.x) * (bl.x - tl.x) + (tr.y - tl.y) * (bl.y - tl.y)) / (dTop * dLeft)
  if (Math.abs(dot) > 0.25) return null

  const avgMod = (tl.modSize + tr.modSize + bl.modSize) / 3
  const estDim = Math.round(((dTop + dLeft) / (2 * avgMod)) + 7)
  const estVersion = Math.max(1, Math.min(20, Math.round((estDim - 17) / 4)))

  // Try estimated version first, then neighboring ±1 versions (handles fractional pixel scaling).
  const versionsToTry = [estVersion]
  if (estVersion > 1) versionsToTry.push(estVersion - 1)
  if (estVersion < 20) versionsToTry.push(estVersion + 1)

  for (const v of versionsToTry) {
    const dim = 4 * v + 17
    const matrix = sampleMatrixAffine(grid, tl, tr, bl, dim)
    // For V>=7, verify version info if present and try that version too.
    if (v >= 7) {
      let v1 = 0
      for (let r = 5; r >= 0; r -= 1) {
        for (let c = dim - 9; c >= dim - 11; c -= 1) {
          v1 = (v1 << 1) | matrix[r * dim + c]
        }
      }
      let v2 = 0
      for (let c = 5; c >= 0; c -= 1) {
        for (let r = dim - 9; r >= dim - 11; r -= 1) {
          v2 = (v2 << 1) | matrix[r * dim + c]
        }
      }
      const parsedV = decodeVersionInfo(v1, v2)
      if (parsedV >= 7 && parsedV <= 20 && parsedV !== v && !versionsToTry.includes(parsedV)) {
        versionsToTry.push(parsedV)
      }
    }
    const decoded = decodeQrMatrix(matrix, dim)
    if (decoded !== null) return decoded
  }
  return null
}

/**
 * Decode a QR code from an RGBA pixel buffer.
 * @param {{ width: number, height: number, data: Uint8Array | Uint8ClampedArray | Buffer }} image
 * @returns {string | null}
 */
export function decodeQrFromRgba(image) {
  if (!image || !hasSafeDimensions(image.width, image.height) || !image.data) return null
  if (image.width < 17 || image.height < 17) return null
  if (image.data.length < image.width * image.height * 4) return null

  for (const invert of [false, true]) {
    const grid = binarizeRgba(image.width, image.height, image.data, { pad: 4, invert })
    const patterns = findFinderPatterns(grid)
    if (patterns.length < 3) continue
    for (let i = 0; i < patterns.length; i += 1) {
      for (let j = i + 1; j < patterns.length; j += 1) {
        for (let k = j + 1; k < patterns.length; k += 1) {
          const decoded = tryDecodeFromTriplet(grid, patterns[i], patterns[j], patterns[k])
          if (decoded !== null) return decoded
        }
      }
    }
  }
  return null
}

const MAX_QR_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_QR_DATA_URL_CHARS = Math.ceil((MAX_QR_IMAGE_BYTES * 4) / 3) + 256
const MAX_QR_IMAGE_DIMENSION = 4096
const MAX_QR_IMAGE_PIXELS = 4_000_000

export function hasSafeDimensions(width, height) {
  return Number.isInteger(width) && Number.isInteger(height)
    && width > 0 && height > 0
    && width <= MAX_QR_IMAGE_DIMENSION && height <= MAX_QR_IMAGE_DIMENSION
    && width * height <= MAX_QR_IMAGE_PIXELS
}

function hasValidPngHeader(buf) {
  // 8-byte PNG signature + 4-byte IHDR length + 4-byte 'IHDR' + 4-byte width + 4-byte height.
  if (buf.length < 24) return false
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47
    || buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a) {
    return false
  }
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) return false
  if (buf.length < 33 || buf.readUInt32BE(8) !== 13 || !hasSafeDimensions(buf.readUInt32BE(16), buf.readUInt32BE(20))) return false
  // pngjs inflates interlaced images without an output bound. A second IHDR
  // could also override the checked dimensions. Fall back to the rendered QR.
  if (buf[28] !== 0) return false
  for (let offset = 33; offset + 12 <= buf.length;) {
    const size = buf.readUInt32BE(offset)
    if (offset + size + 12 > buf.length) return false
    const type = buf.toString('latin1', offset + 4, offset + 8)
    if (type === 'IHDR') return false
    if (type === 'IEND') return size === 0 && offset + 12 === buf.length
    offset += size + 12
  }
  return false
}

/**
 * Decode a QR code from a PNG or JPEG Buffer (or data URL).
 * @param {Buffer | Uint8Array | string} input
 * @returns {string | null}
 */
export function decodeQrFromImageBuffer(input) {
  let buf = input
  if (typeof input === 'string') {
    if (input.length > MAX_QR_DATA_URL_CHARS) return null
    const trimmed = input.trim()
    const match = /^data:image\/(?:png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed)
    if (!match) return null
    buf = Buffer.from(match[1], 'base64')
  }
  if (!Buffer.isBuffer(buf)) {
    if (buf instanceof Uint8Array) buf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
    else return null
  }
  if (buf.length < 8 || buf.length > MAX_QR_IMAGE_BYTES) return null
  // PNG magic header (validate IHDR dimensions before zlib decompression to prevent PNG bombs)
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    if (!hasValidPngHeader(buf)) return null
    try {
      const png = PNG.sync.read(buf)
      if (!hasSafeDimensions(png.width, png.height)) return null
      return decodeQrFromRgba({ width: png.width, height: png.height, data: png.data })
    } catch {
      return null
    }
  }
  // JPEG magic header (bound resolution and decoder memory usage)
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    try {
      const img = jpeg.decode(buf, { useTArray: true, maxResolutionInMP: MAX_QR_IMAGE_PIXELS / 1_000_000, maxMemoryUsageInMB: 64 })
      if (!hasSafeDimensions(img.width, img.height)) return null
      return decodeQrFromRgba({ width: img.width, height: img.height, data: img.data })
    } catch {
      return null
    }
  }
  return null
}
