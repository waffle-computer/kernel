/** Input and output of a command: pipes between the page's process and the program. */
import type { PipePair } from "../../core.ts"
import type { PageProcess } from "../own/process.ts"
import { TurnShare } from "../own/turns.ts"
import type { CommandOptions, CommandOutput } from "../types/commands.ts"
import { Capture } from "./streams/capture.ts"
import { Input } from "./streams/input.ts"
import { PipeEnd } from "./streams/pipe-end.ts"

const CLOSED = "closed"
/** No descriptor of the page. */
const NONE = -1

export type StreamOptions = Pick<CommandOptions, "stdin" | "stdout" | "stderr">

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
  /**
   * Settled when `over` is and both outputs have ended. Once `stopped` is settled too, what they hold is enough: a program
   * outside the command may have its output, and keep that open for good. Rejects with what a callback or the input's source
   * has thrown.
   */
  carry(over: Promise<unknown>, stopped?: Promise<unknown>): Promise<void>
  /** Gives up what the page still holds, and the source of the input. */
  close(): Promise<void>
  results(): Outputs
}
export interface Outputs {
  readonly stdout: CommandOutput
  readonly stderr: CommandOutput
}
export type OpenStreams = (process: PageProcess, options: StreamOptions) => Promise<Streams>

class PipeStreams implements Streams {
  readonly given: [number, number, number] = [NONE, NONE, NONE]
  private readonly input: Input
  private readonly out: Capture
  private readonly err: Capture
  /** The page's own ends. A stream that is closed for the program has none. */
  private inEnd: PipeEnd | undefined
  private outEnd: PipeEnd | undefined
  private errEnd: PipeEnd | undefined
  private readonly share = new TurnShare()
  /** No callback is called any more. */
  private isOver = false

  private constructor(
    private readonly process: PageProcess,
    private readonly options: StreamOptions,
  ) {
    this.input = new Input(options.stdin)
    this.out = new Capture(options.stdout)
    this.err = new Capture(options.stderr)
  }
  static async open(process: PageProcess, options: StreamOptions): Promise<Streams> {
    const streams = new PipeStreams(process, options)
    try {
      await streams.openAll()
    } catch (error) {
      await streams.close()
      throw error
    }
    return streams
  }
  private async openAll(): Promise<void> {
    const { stdin, stdout, stderr } = this.options
    const open = [stdin, stdout, stderr].filter((stream) => stream !== CLOSED)
    const pairs = (await this.process.pipes(open.length)).values()
    if (stdin !== CLOSED) this.inEnd = this.split(pairs.next().value!, 0)
    if (stdout !== CLOSED) this.outEnd = this.split(pairs.next().value!, 1)
    if (stderr !== CLOSED) this.errEnd = this.split(pairs.next().value!, 2)
    if (typeof stdin === "function") await this.process.deferInput(this.given[0])
  }
  /** The program gets one end as its descriptor `target`. Answers the other one. */
  private split([read, write]: PipePair, target: 0 | 1 | 2): PipeEnd {
    this.given[target] = target === 0 ? read : write
    return new PipeEnd(this.process, target === 0 ? write : read)
  }
  async handedOver(): Promise<void> {
    for (const [at, fd] of this.given.entries()) {
      this.given[at] = NONE
      if (fd !== NONE) await this.process.close(fd)
    }
  }
  async close(): Promise<void> {
    this.isOver = true
    this.input.stop()
    for (const end of [this.inEnd, this.outEnd, this.errEnd]) await end?.close()
  }
  /** The input may have no end, so only its failure counts. */
  async carry(
    over: Promise<unknown>,
    stopped: Promise<unknown> = new Promise(() => {}),
  ): Promise<void> {
    const { promise: failed, reject } = Promise.withResolvers<never>()
    const fail = (error: unknown): void => {
      this.isOver = true
      reject(error)
    }
    if (this.inEnd) this.input.feed(this.inEnd, this.share).catch(fail)
    const outputs = [this.drain(this.outEnd, this.out), this.drain(this.errEnd, this.err)]
    for (const output of outputs) output.catch(fail)
    const isLast = (): void => {
      this.outEnd?.last()
      this.errEnd?.last()
    }
    Promise.all([over, stopped]).then(isLast, () => {})
    await Promise.race([Promise.all([over].concat(outputs)), failed])
  }
  results(): Outputs {
    return { stdout: this.out.result(), stderr: this.err.result() }
  }
  /** After a failure nobody is called any more, also not for a chunk of the other output that is on its way already. */
  private show(chunk: Uint8Array, capture: Capture): void {
    try {
      capture.add(chunk)
    } catch (error) {
      this.isOver = true
      throw error
    }
  }
  private async drain(end: PipeEnd | undefined, capture: Capture): Promise<void> {
    if (!end) return
    for (;;) {
      // A read takes all that is there, so it is the last one when it began after `last`.
      const { isLast } = end
      const chunk = await end.read()
      if (!chunk || this.isOver) return
      // The callback may send the chunk away, and then it is empty.
      const { length } = chunk
      this.show(chunk, capture)
      if (isLast) return
      await this.share.spend(length)
    }
  }
}
export const openStreams: OpenStreams = PipeStreams.open
