/**
 * `terminal: true`: the command finds terminals where others have pipes, and the page gets its output as if they were pipes.
 * Each output has a terminal of its own, so they don't mix. Nobody types at them, and they are no session's terminal.
 */
import type { Screen } from "../../../terminals/screen.ts"
import type { PageProcess } from "../../own/process.ts"
import type { PageTerminals } from "../../own/terminals.ts"
import {
  Capture,
  type OpenStreams,
  type Outputs,
  type StreamOptions,
  type Streams,
} from "../streams.ts"

const CLOSED = "closed"
/** No descriptor of the page. */
const NONE = -1

export const captured =
  (open: OpenStreams): OpenStreams =>
  async (process, options) => {
    const { stdin = CLOSED } = options
    const terminals = await process.terminals()
    const pipes = await open(process, { stdin, stdout: CLOSED, stderr: CLOSED })
    const streams = new CapturedStreams(process, terminals, pipes, options)
    try {
      await streams.open()
    } catch (error) {
      await streams.handedOver()
      await streams.close()
      throw error
    }
    return streams
  }

class CapturedStreams implements Streams {
  readonly given: [number, number, number] = [NONE, NONE, NONE]
  private readonly out: Capture
  private readonly err: Capture
  private readonly screens: Screen[] = []
  /** Reads each output to its end. */
  private readonly drains: (() => Promise<void>)[] = []
  /** Descriptors of the page for the program's sides. */
  private readonly sides: number[] = []
  /** No callback is called any more. */
  private isOver = false

  constructor(
    private readonly process: PageProcess,
    private readonly terminals: PageTerminals,
    private readonly pipes: Streams,
    private readonly options: StreamOptions,
  ) {
    this.out = new Capture(options.stdout)
    this.err = new Capture(options.stderr)
  }
  async open(): Promise<void> {
    const { given, pipes, options } = this
    given[0] = pipes.given[0]
    if (options.stdout !== CLOSED) given[1] = await this.add(this.out)
    if (options.stderr !== CLOSED) given[2] = await this.add(this.err)
    if (options.stdin === undefined)
      given[0] = this.sides[0] ?? (await this.add(new Capture(CLOSED)))
  }
  private async add(capture: Capture): Promise<number> {
    const screen = await this.terminals.openUnseen()
    this.screens.push(screen)
    this.drains.push(() => this.drain(screen, capture))
    const side = await this.terminals.programSide(screen)
    this.sides.push(side)
    return side
  }
  private async drain(screen: Screen, capture: Capture): Promise<void> {
    for (let chunk = await screen.read(); chunk && !this.isOver; chunk = await screen.read())
      capture.add(chunk)
  }
  async handedOver(): Promise<void> {
    for (const side of this.sides.splice(0)) await this.process.close(side)
    await this.pipes.handedOver()
  }
  async carry(over: Promise<unknown>): Promise<void> {
    const outputs = this.drains.map((drain) => drain())
    await this.pipes.carry(Promise.all([over].concat(outputs)))
  }
  async close(): Promise<void> {
    this.isOver = true
    for (const screen of this.screens) screen.close()
    await this.pipes.close()
  }
  results(): Outputs {
    return { stdout: this.out.result(), stderr: this.err.result() }
  }
}
