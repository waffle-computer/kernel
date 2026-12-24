/** Reads and writes the values of the WebAssembly binary format for the interrupt rewriter. */
const encoder = new TextEncoder()
// Wasm names are length-delimited: a leading U+FEFF is content, not a BOM.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export function fail(reason: string): never {
  throw new WebAssembly.CompileError(`Cannot instrument WebAssembly: ${reason}`)
}

export class Reader {
  position = 0
  readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }
  byte(): number {
    const value = this.bytes[this.position++]
    if (value === undefined) fail("truncated binary")
    return value
  }
  u32(): number {
    let result = 0
    let multiplier = 1
    for (let i = 0; i < 5; i++) {
      const byte = this.byte()
      if (i === 4 && byte > 15) fail("u32 LEB overflow")
      result += (byte & 127) * multiplier
      if (!(byte & 128)) return result
      multiplier *= 128
    }
    return fail("u32 LEB overflow")
  }
  signed(maxBytes: number): number {
    let result = 0
    let multiplier = 1
    for (let i = 0; i < maxBytes; i++) {
      const byte = this.byte()
      result += (byte & 127) * multiplier
      multiplier *= 128
      if (!(byte & 128)) return byte & 64 ? result - multiplier : result
    }
    return fail("signed LEB overflow")
  }
  take(length: number): Uint8Array {
    if (length > this.bytes.length - this.position) fail("truncated binary")
    const result = this.bytes.subarray(this.position, this.position + length)
    this.position += length
    return result
  }
  name(): string {
    const bytes = this.take(this.u32())
    try {
      return decoder.decode(bytes)
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      return fail("invalid UTF-8 name")
    }
  }
  done(): void {
    if (this.position !== this.bytes.length) fail("unconsumed section or function body")
  }
}

/** Grow geometrically, and copy whole unchanged instruction spans, not opcodes. */
export class Writer {
  private buffer: Uint8Array
  private length = 0
  constructor(capacity = 128) {
    this.buffer = new Uint8Array(capacity)
  }
  bytes(bytes: Uint8Array): void {
    const required = this.length + bytes.length
    if (required > this.buffer.length) {
      const buffer = new Uint8Array(Math.max(required, this.buffer.length * 2))
      buffer.set(this.buffer.subarray(0, this.length))
      this.buffer = buffer
    }
    this.buffer.set(bytes, this.length)
    this.length = required
  }
  byte(byte: number): void {
    if (this.length === this.buffer.length) {
      const buffer = new Uint8Array(Math.max(16, this.length * 2))
      buffer.set(this.buffer)
      this.buffer = buffer
    }
    this.buffer[this.length++] = byte
  }
  all(...bytes: readonly number[]): void {
    for (const byte of bytes) this.byte(byte)
  }
  u32(value: number): void {
    do {
      const byte = value % 128
      value = Math.floor(value / 128)
      this.byte(byte | (value ? 128 : 0))
    } while (value)
  }
  i32(value: number): void {
    for (;;) {
      const byte = value & 127
      value >>= 7
      const done = (value === 0 && !(byte & 64)) || (value === -1 && Boolean(byte & 64))
      this.byte(byte | (done ? 0 : 128))
      if (done) return
    }
  }
  name(value: string): void {
    const bytes = encoder.encode(value)
    this.u32(bytes.length)
    this.bytes(bytes)
  }
  get position(): number {
    return this.length
  }
  /** What was written, without a copy. It stays valid only until the next write. */
  written(): Uint8Array {
    return this.buffer.subarray(0, this.length)
  }
  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.slice(0, this.length)
  }
}
