const CRC32_POLYNOMIAL = 0xedb88320
const CRC32_TABLE_SIZE = 256
const CRC32_SLICE_COUNT = 8
const CRC32_XOR_MASK = -1
const BYTE_MASK = 0xff
const BITS_PER_BYTE = 8
const WORD_BYTES = 4
const WORD_ALIGN_MASK = 3
const SLICE8_MIN_WORDS = 2
const SHIFT_BYTE_1 = 8
const SHIFT_BYTE_2 = 16
const SHIFT_BYTE_3 = 24
const HOST_IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

let crcT0: Uint32Array | undefined
let crcT1: Uint32Array
let crcT2: Uint32Array
let crcT3: Uint32Array
let crcT4: Uint32Array
let crcT5: Uint32Array
let crcT6: Uint32Array
let crcT7: Uint32Array

function initCrcTables(): Uint32Array {
  const flat = new Uint32Array(CRC32_SLICE_COUNT * CRC32_TABLE_SIZE)
  const t0 = flat.subarray(0, CRC32_TABLE_SIZE)
  for (let i = 0; i < CRC32_TABLE_SIZE; i++) {
    let crc = i
    for (let bit = 0; bit < BITS_PER_BYTE; bit++) {
      crc = (crc & 1) !== 0 ? CRC32_POLYNOMIAL ^ (crc >>> 1) : crc >>> 1
    }
    t0[i] = crc >>> 0
  }
  const slices: Uint32Array[] = [t0]
  for (let slice = 1; slice < CRC32_SLICE_COUNT; slice++) {
    const prev = slices[slice - 1]!
    const cur = flat.subarray(slice * CRC32_TABLE_SIZE, (slice + 1) * CRC32_TABLE_SIZE)
    for (let i = 0; i < CRC32_TABLE_SIZE; i++) {
      const p = prev[i]!
      cur[i] = (t0[p & BYTE_MASK]! ^ (p >>> BITS_PER_BYTE)) >>> 0
    }
    slices.push(cur)
  }
  crcT0 = t0
  crcT1 = slices[1]!
  crcT2 = slices[2]!
  crcT3 = slices[3]!
  crcT4 = slices[4]!
  crcT5 = slices[5]!
  crcT6 = slices[6]!
  crcT7 = slices[7]!
  return t0
}

function crc32Slice8Words(u32: Uint32Array, initialCrc: number): number {
  const t0 = crcT0!
  const t1 = crcT1
  const t2 = crcT2
  const t3 = crcT3
  const t4 = crcT4
  const t5 = crcT5
  const t6 = crcT6
  const t7 = crcT7
  let crc = initialCrc
  let w = 0
  const words = u32.length
  const wEnd2 = words - 1
  while (w < wEnd2) {
    const lo = (u32[w]! ^ crc) | 0
    const hi = u32[w + 1]! | 0
    crc =
      t7[lo & BYTE_MASK]! ^
      t6[(lo >>> SHIFT_BYTE_1) & BYTE_MASK]! ^
      t5[(lo >>> SHIFT_BYTE_2) & BYTE_MASK]! ^
      t4[lo >>> SHIFT_BYTE_3]! ^
      t3[hi & BYTE_MASK]! ^
      t2[(hi >>> SHIFT_BYTE_1) & BYTE_MASK]! ^
      t1[(hi >>> SHIFT_BYTE_2) & BYTE_MASK]! ^
      t0[hi >>> SHIFT_BYTE_3]!
    w += SLICE8_MIN_WORDS
  }
  if (w < words) {
    const word = (u32[w]! ^ crc) | 0
    crc =
      t3[word & BYTE_MASK]! ^
      t2[(word >>> SHIFT_BYTE_1) & BYTE_MASK]! ^
      t1[(word >>> SHIFT_BYTE_2) & BYTE_MASK]! ^
      t0[word >>> SHIFT_BYTE_3]!
  }
  return crc
}

/** Standard CRC-32/ISO-HDLC over a byte slice using slice-by-8 lookup (Spec Section 6). */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.byteLength, seed = 0): number {
  const limit = Math.min(end, bytes.byteLength)
  let i = Math.max(0, start)
  if (i >= limit) return seed >>> 0
  const t0 = crcT0 ?? initCrcTables()
  let crc = (seed ^ CRC32_XOR_MASK) | 0
  const misalign = (bytes.byteOffset + i) & WORD_ALIGN_MASK
  if (misalign !== 0) {
    const prefixEnd = Math.min(limit, i + (WORD_BYTES - misalign))
    while (i < prefixEnd) {
      crc = t0[(crc ^ bytes[i]!) & BYTE_MASK]! ^ (crc >>> BITS_PER_BYTE)
      i++
    }
  }
  const alignedWords = Math.floor((limit - i) / WORD_BYTES)
  if (HOST_IS_LITTLE_ENDIAN && alignedWords >= SLICE8_MIN_WORDS) {
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset + i, alignedWords)
    crc = crc32Slice8Words(u32, crc)
    i += alignedWords * WORD_BYTES
  }
  while (i < limit) {
    crc = t0[(crc ^ bytes[i]!) & BYTE_MASK]! ^ (crc >>> BITS_PER_BYTE)
    i++
  }
  return (crc ^ CRC32_XOR_MASK) >>> 0
}

const SHA256_BLOCK_BYTES = 64
const SHA256_TWO_BLOCK_BYTES = 128
const SHA256_PAD_THRESHOLD = 56
const SHA256_PAD_SENTINEL = 0x80
const SHA256_STATE_WORDS = 8
const SHA256_ROUNDS = 64
const SHA256_SCHEDULE_WORDS = 16
const SHA256_DIGEST_BYTES = 32
const SHA256_BIT_LENGTH_BYTES = 8
const U32_MODULO = 0x1_0000_0000
const BYTES_TO_BITS_SHIFT = 3
const BYTES_TO_BITS_CARRY_SHIFT = 29

const SHA256_K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const SHA256_IV = new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

function compressSha256Block(
  state: Int32Array,
  block: Uint8Array,
  offset: number,
  w: Int32Array,
): void {
  const k = SHA256_K
  for (let i = 0; i < SHA256_SCHEDULE_WORDS; i++) {
    const p = offset + (i << 2)
    w[i] =
      (block[p]! << SHIFT_BYTE_3) |
      (block[p + 1]! << SHIFT_BYTE_2) |
      (block[p + 2]! << SHIFT_BYTE_1) |
      block[p + 3]!
  }
  for (let i = SHA256_SCHEDULE_WORDS; i < SHA256_ROUNDS; i++) {
    const w15 = w[i - 15]!
    const w2 = w[i - 2]!
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0
  }
  let a = state[0]!
  let b = state[1]!
  let c = state[2]!
  let d = state[3]!
  let e = state[4]!
  let f = state[5]!
  let g = state[6]!
  let h = state[7]!

  for (let i = 0; i < SHA256_ROUNDS; i++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
    const ch = (e & f) ^ (~e & g)
    const t1 = (h + s1 + ch + k[i]! + w[i]!) | 0
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
    const maj = (a & b) ^ (a & c) ^ (b & c)
    const t2 = (s0 + maj) | 0
    h = g
    g = f
    f = e
    e = (d + t1) | 0
    d = c
    c = b
    b = a
    a = (t1 + t2) | 0
  }

  state[0] = (state[0]! + a) | 0
  state[1] = (state[1]! + b) | 0
  state[2] = (state[2]! + c) | 0
  state[3] = (state[3]! + d) | 0
  state[4] = (state[4]! + e) | 0
  state[5] = (state[5]! + f) | 0
  state[6] = (state[6]! + g) | 0
  state[7] = (state[7]! + h) | 0
}

function writeU32Be(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> SHIFT_BYTE_3) & BYTE_MASK
  buf[offset + 1] = (value >>> SHIFT_BYTE_2) & BYTE_MASK
  buf[offset + 2] = (value >>> SHIFT_BYTE_1) & BYTE_MASK
  buf[offset + 3] = value & BYTE_MASK
}

/**
 * Streaming FIPS 180-4 SHA-256 hasher (chunk-boundary-independent, cloneable for op rollback).
 *
 * Why inline instead of a library / Web Crypto:
 * - `@waffle-os/runtime` ships with zero runtime npm dependencies to protect the 19.5 KiB core
 *   bundle ceiling and browser-worker portability.
 * - Web Crypto `SubtleCrypto.digest()` is one-shot async (no incremental `update()` or `clone()`
 *   state snapshots for synchronous rollback of failed FileStage appends).
 * - Node `crypto.createHash` is unavailable in browser Workers and lacks portable `clone()`.
 */
export class Sha256Hasher {
  private readonly state = new Int32Array(SHA256_IV)
  private readonly buf = new Uint8Array(SHA256_BLOCK_BYTES)
  private readonly work = new Int32Array(SHA256_ROUNDS)
  private readonly pad = new Uint8Array(SHA256_TWO_BLOCK_BYTES)
  private readonly snap = new Int32Array(SHA256_STATE_WORDS)
  private bufLen = 0
  private totalLo = 0
  private totalHi = 0

  update(bytes: Uint8Array): this {
    const len = bytes.byteLength
    if (len === 0) return this
    const nextLo = this.totalLo + len
    if (nextLo >= U32_MODULO) {
      this.totalHi += Math.floor(nextLo / U32_MODULO)
      this.totalLo = nextLo >>> 0
    } else {
      this.totalLo = nextLo
    }
    let pos = 0
    if (this.bufLen > 0) {
      const take = Math.min(SHA256_BLOCK_BYTES - this.bufLen, len)
      this.buf.set(bytes.subarray(0, take), this.bufLen)
      this.bufLen += take
      pos += take
      if (this.bufLen === SHA256_BLOCK_BYTES) {
        compressSha256Block(this.state, this.buf, 0, this.work)
        this.bufLen = 0
      }
    }
    while (pos + SHA256_BLOCK_BYTES <= len) {
      compressSha256Block(this.state, bytes, pos, this.work)
      pos += SHA256_BLOCK_BYTES
    }
    if (pos < len) {
      this.buf.set(bytes.subarray(pos), 0)
      this.bufLen = len - pos
    }
    return this
  }

  clone(): Sha256Hasher {
    const copy = new Sha256Hasher()
    copy.state.set(this.state)
    copy.buf.set(this.buf)
    copy.bufLen = this.bufLen
    copy.totalLo = this.totalLo
    copy.totalHi = this.totalHi
    return copy
  }

  /** Compute final 32-byte digest without mutating this hasher's streaming state. */
  digest(): Uint8Array {
    this.snap.set(this.state)
    const padLen = this.bufLen < SHA256_PAD_THRESHOLD ? SHA256_BLOCK_BYTES : SHA256_TWO_BLOCK_BYTES
    this.pad.fill(0, this.bufLen, padLen)
    if (this.bufLen > 0) this.pad.set(this.buf.subarray(0, this.bufLen), 0)
    this.pad[this.bufLen] = SHA256_PAD_SENTINEL
    const bitLo = (this.totalLo << BYTES_TO_BITS_SHIFT) >>> 0
    const bitHi =
      ((this.totalHi << BYTES_TO_BITS_SHIFT) | (this.totalLo >>> BYTES_TO_BITS_CARRY_SHIFT)) >>> 0
    const lengthOffset = padLen - SHA256_BIT_LENGTH_BYTES
    writeU32Be(this.pad, lengthOffset, bitHi)
    writeU32Be(this.pad, lengthOffset + WORD_BYTES, bitLo)
    for (let off = 0; off < padLen; off += SHA256_BLOCK_BYTES) {
      compressSha256Block(this.snap, this.pad, off, this.work)
    }
    const out = new Uint8Array(SHA256_DIGEST_BYTES)
    for (let i = 0; i < SHA256_STATE_WORDS; i++) {
      writeU32Be(out, i * WORD_BYTES, this.snap[i]!)
    }
    return out
  }
}
