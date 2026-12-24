/** One output of a command on the page: its chunks go to a callback, and its beginning into the result. */
import type { CommandOptions, CommandOutput } from "../../types/commands.ts"
import { takePart } from "../../own/callbacks.ts"

const CLOSED = "closed"
const DEFAULT_LIMIT = 64 * 1024
const FIRST_ROOM = 4096
const REFUSAL = "Command output callbacks must return undefined synchronously"

export class Capture {
  private readonly limit: number
  private readonly onChunk: ((bytes: Uint8Array) => unknown) | undefined
  /** Never shared with another output, because the page gets it and may send its buffer away. */
  private bytes = new Uint8Array(0)
  private size = 0
  private truncated = false

  constructor(sink: CommandOptions["stdout"]) {
    const { limitBytes = DEFAULT_LIMIT, onChunk } =
      sink === CLOSED ? { limitBytes: 0 } : (sink ?? {})
    this.limit = limitBytes
    this.onChunk = onChunk
  }
  /** `chunk` belongs to the callback afterwards, which may change it or send it away. Throws what that throws. */
  add(chunk: Uint8Array): void {
    this.keep(chunk)
    if (this.onChunk) takePart(this.onChunk, REFUSAL, chunk)
  }
  private keep(chunk: Uint8Array): void {
    const count = Math.min(chunk.length, this.limit - this.size)
    if (count < chunk.length) this.truncated = true
    if (count === 0) return
    this.makeRoom(this.size + count)
    this.bytes.set(chunk.subarray(0, count), this.size)
    this.size += count
  }
  private makeRoom(size: number): void {
    if (size <= this.bytes.length) return
    const grown = new Uint8Array(
      Math.min(this.limit, Math.max(size, FIRST_ROOM, 2 * this.bytes.length)),
    )
    grown.set(this.bytes)
    this.bytes = grown
  }
  result(): CommandOutput {
    const { bytes, size, truncated } = this
    return { bytes: bytes.length === size ? bytes : bytes.slice(0, size), truncated }
  }
}
