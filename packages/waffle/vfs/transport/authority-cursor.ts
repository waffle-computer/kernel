import { Errno, VfsErrnoError } from "../errno.js"

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export class BinaryCursor {
  private pos = 0
  readonly view: DataView
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  get offset(): number {
    return this.pos
  }
  seek(offset: number): void {
    this.pos = offset
  }
  requireWrite(need: number): void {
    if (this.pos + need > this.bytes.byteLength) {
      throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT payload exceeds lane buffer")
    }
  }
  requireRead(need: number): void {
    if (this.pos + need > this.bytes.byteLength) {
      throw new VfsErrnoError(Errno.EINVAL, "Malformed STAGE_CONTEXT payload")
    }
  }
  writeU8(v: number): void {
    this.requireWrite(1)
    this.bytes[this.pos++] = v & 0xff
  }
  writeU16(v: number): void {
    this.requireWrite(2)
    this.view.setUint16(this.pos, v, true)
    this.pos += 2
  }
  writeI32(v: number): void {
    this.requireWrite(4)
    this.view.setInt32(this.pos, v, true)
    this.pos += 4
  }
  writeU32(v: number): void {
    this.requireWrite(4)
    this.view.setUint32(this.pos, v >>> 0, true)
    this.pos += 4
  }
  writeU64(v: bigint): void {
    if (v < 0n || v > 0xffff_ffff_ffff_ffffn) {
      throw new VfsErrnoError(Errno.EINVAL, "STAGE_CONTEXT rights out of range")
    }
    this.requireWrite(8)
    this.view.setBigUint64(this.pos, v, true)
    this.pos += 8
  }
  writeString(value: string): void {
    const encoded = utf8Encoder.encode(value)
    if (encoded.byteLength > 0xffff) {
      throw new VfsErrnoError(Errno.ENAMETOOLONG, "STAGE_CONTEXT path exceeds u16 length")
    }
    this.writeU16(encoded.byteLength)
    this.requireWrite(encoded.byteLength)
    this.bytes.set(encoded, this.pos)
    this.pos += encoded.byteLength
  }
  readU8(): number {
    this.requireRead(1)
    return this.bytes[this.pos++]!
  }
  readU16(): number {
    this.requireRead(2)
    const value = this.view.getUint16(this.pos, true)
    this.pos += 2
    return value
  }
  readI32(): number {
    this.requireRead(4)
    const value = this.view.getInt32(this.pos, true)
    this.pos += 4
    return value
  }
  readU32(): number {
    this.requireRead(4)
    const value = this.view.getUint32(this.pos, true)
    this.pos += 4
    return value
  }
  readU64(): bigint {
    this.requireRead(8)
    const value = this.view.getBigUint64(this.pos, true)
    this.pos += 8
    return value
  }
  readString(): string {
    const len = this.readU16()
    this.requireRead(len)
    const slice = this.bytes.subarray(this.pos, this.pos + len)
    this.pos += len
    return utf8Decoder.decode(slice)
  }
}
