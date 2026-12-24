/** Input and output of a command: pipes between the page's process and the program. */
import { reportLater } from "../own/callbacks.ts"
import type { PageProcess } from "../own/process.ts"
import { nextTurn } from "../../core.ts"
import type { CommandOptions, CommandOutput } from "../types/commands.ts"

const CLOSED = "closed"
/** No descriptor of the page. */
const NONE = -1
/** A pipe holds so much. */
const PIPE_BYTES = 64 * 1024
/** So much of one stream comes in one turn of the page. Then others get theirs. */
const TURN_BYTES = 256 * 1024
const DEFAULT_LIMIT = 64 * 1024
const FIRST_ROOM = 4096
const EMPTY = new Uint8Array(0)

export type StreamOptions = Pick<CommandOptions, "stdin" | "stdout" | "stderr">
type Sink = CommandOptions["stdout"]

/** The ends of one command's streams. */
export interface Streams {
  /** Descriptors of the page that the program gets as 0, 1 and 2. */
  readonly given: readonly [number, number, number]
  /** The terminal that the program's session gets. */
  readonly terminal?: number
  /** Throws when that terminal was closed. Its number may belong to another one then. */
  readonly mustGoOn?: () => void
  /** The program has them now, or never will. */
  handedOver(): Promise<void>
  /** Settled when `over` is and both outputs have ended. Rejects with what a callback or the input's source has thrown. */
  carry(over: Promise<unknown>): Promise<void>
  /** Gives up what the page still holds, and the source of the input. */
  close(): Promise<void>
  results(): Outputs
}
export interface Outputs {
  readonly stdout: CommandOutput
  readonly stderr: CommandOutput
}
export type OpenStreams = (process: PageProcess, options: StreamOptions) => Promise<Streams>

/** What `result` tells about one output, and the chunks on their way there. */
export class Capture {
  private readonly limit: number
  private readonly onChunk: ((bytes: Uint8Array) => unknown) | undefined
  private bytes = EMPTY
  private size = 0
  private truncated = false

  constructor(sink: Sink) {
    const { limitBytes = DEFAULT_LIMIT, onChunk } =
      sink === CLOSED ? { limitBytes: 0 } : (sink ?? {})
    this.limit = limitBytes
    this.onChunk = onChunk
  }
  /** `chunk` belongs to the callback afterwards. Throws what that throws. */
  add(chunk: Uint8Array): void {
    this.keep(chunk)
    const answer = this.onChunk?.(chunk)
    if (answer === undefined) return
    if (answer instanceof Promise) answer.catch(() => {})
    throw new TypeError("Command output callbacks must return undefined synchronously")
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

class PipeStreams implements Streams {
  readonly given: [number, number, number] = [NONE, NONE, NONE]
  /** The page's own ends. */
  private readonly ends: [number, number, number] = [NONE, NONE, NONE]
  private readonly out: Capture
  private readonly err: Capture
  private source: ReadableStreamDefaultReader<Uint8Array> | undefined

  private constructor(
    private readonly process: PageProcess,
    private readonly options: StreamOptions,
  ) {
    this.out = new Capture(options.stdout)
    this.err = new Capture(options.stderr)
  }
  static async open(process: PageProcess, options: StreamOptions): Promise<Streams> {
    const streams = new PipeStreams(process, options)
    try {
      await streams.openAll()
    } catch (error) {
      await streams.handedOver()
      await streams.close()
      throw error
    }
    return streams
  }
  private async openAll(): Promise<void> {
    const { process, options, given, ends } = this
    if (options.stdin !== CLOSED) [given[0], ends[0]] = await process.pipe()
    if (options.stdout !== CLOSED) [ends[1], given[1]] = await process.pipe()
    if (options.stderr !== CLOSED) [ends[2], given[2]] = await process.pipe()
  }
  handedOver(): Promise<void> {
    return this.closeAll(this.given)
  }
  async close(): Promise<void> {
    this.letSourceGo()
    await this.closeAll(this.ends)
  }
  private async closeAll(all: [number, number, number]): Promise<void> {
    for (const [at, fd] of all.entries()) {
      all[at] = NONE
      if (fd !== NONE) await this.process.close(fd)
    }
  }
  /** The input may have no end, so only its failure counts. */
  async carry(over: Promise<unknown>): Promise<void> {
    const { promise: failed, reject } = Promise.withResolvers<never>()
    this.feed().catch(reject)
    const outputs = [this.drain(1, this.out), this.drain(2, this.err)]
    await Promise.race([Promise.all([over].concat(outputs)), failed])
  }
  results(): Outputs {
    return { stdout: this.out.result(), stderr: this.err.result() }
  }
  private async drain(at: 1 | 2, capture: Capture): Promise<void> {
    const { process } = this
    const fd = this.ends[at]
    if (fd === NONE) return
    for (let turn = 0; ;) {
      const chunk = await process.take(fd, PIPE_BYTES)
      if (!chunk) return
      capture.add(chunk)
      turn += chunk.length
      if (turn < TURN_BYTES) continue
      turn = 0
      await nextTurn()
    }
  }
  private async feed(): Promise<void> {
    const fd = this.ends[0]
    if (fd === NONE) return
    const { stdin = EMPTY } = this.options
    if (stdin instanceof Uint8Array) await this.push(fd, stdin)
    else if (stdin !== CLOSED) await this.pump(fd, stdin)
    // `close` was faster, and another command may have the number by now.
    if (this.ends[0] !== fd) return
    this.ends[0] = NONE
    await this.process.close(fd)
  }
  /** False when nobody reads any more. */
  private async push(fd: number, bytes: Uint8Array): Promise<boolean> {
    for (let at = 0; at < bytes.length;) {
      const count = await this.process.give(fd, bytes.subarray(at, at + PIPE_BYTES))
      if (count < 0) return false
      at += count
    }
    return true
  }
  /** Reads no more from the source than the program takes. */
  private async pump(fd: number, stream: ReadableStream<Uint8Array>): Promise<void> {
    const source = (this.source = stream.getReader())
    for (;;) {
      const { done, value } = await source.read()
      if (done) return
      if (!(value instanceof Uint8Array)) throw new TypeError("Command stdin must be bytes")
      if (!(await this.push(fd, value))) return this.letSourceGo()
    }
  }
  /** Nobody reads the input any more. What its source thinks of that changes nothing here. */
  private letSourceGo(): void {
    void this.source?.cancel().catch(reportLater)
    this.source = undefined
  }
}
export const openStreams: OpenStreams = PipeStreams.open
