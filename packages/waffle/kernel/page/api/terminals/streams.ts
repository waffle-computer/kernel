/** Input and output of a command that has a terminal. */
import { ProcessError } from "../../../../core/control/errors.ts"
import { EBUSY } from "../../../../core/control/errno.ts"
import type { PageProcess } from "../../own/process.ts"
import type { CommandOptions } from "../../types/commands.ts"
import type { Page } from "../page.ts"
import type { OpenStreams, Outputs, StreamOptions, Streams } from "../streams.ts"
import { captured } from "./captured.ts"
import { heldAs, type HeldTerminal } from "./held.ts"

const CLOSED = "closed"
/** No descriptor of the page. */
const NONE = -1

export const busyTerminal = (): ProcessError =>
  new ProcessError(EBUSY, "Terminal is busy with another command")

/** How the streams of a command are opened that asks for `terminal`. `open` makes pipes. */
export function streamsFor(
  page: Page,
  terminal: CommandOptions["terminal"],
  open: OpenStreams,
): OpenStreams {
  if (!terminal) return open
  if (terminal === true) return captured(open)
  const held = heldAs(terminal)
  if (!held?.belongsTo(page)) throw new TypeError("Terminal belongs to another runtime")
  held.mustGoOn()
  return (process, options) => TerminalStreams.open(held, process, options, open)
}

/** What a program prints goes to a terminal that somebody else reads. Only input that the command itself has comes from here. */
class TerminalStreams implements Streams {
  readonly given: [number, number, number] = [NONE, NONE, NONE]
  terminal: number | undefined
  /** The descriptor of the page that the program gets, as often as it wants. */
  private side = NONE

  readonly mustGoOn = (): void => this.held.mustGoOn()

  private constructor(
    private readonly held: HeldTerminal,
    private readonly process: PageProcess,
    private readonly pipes: Streams,
  ) {}
  static async open(
    held: HeldTerminal,
    process: PageProcess,
    options: StreamOptions,
    open: OpenStreams,
  ): Promise<Streams> {
    // Of two commands that are started at once, the first one gets it.
    if (!held.claim()) throw busyTerminal()
    const { stdin = CLOSED } = options
    const pipes = await open(process, { stdin, stdout: CLOSED, stderr: CLOSED }).catch((error) => {
      held.unclaim()
      throw error
    })
    // From here on the streams give the terminal back, once. The next command may have it right afterwards.
    const streams = new TerminalStreams(held, process, pipes)
    await streams.take(options)
    return streams
  }
  private async take({ stdin, stdout, stderr }: StreamOptions): Promise<void> {
    try {
      const { held, process, given, pipes } = this
      const screen = await held.opened
      if (!screen) return held.mustGoOn()
      this.terminal = screen.terminal
      given[0] = pipes.given[0]
      const wants = [stdin === undefined, stdout !== CLOSED, stderr !== CLOSED]
      if (!wants.includes(true)) return
      this.side = await (await process.terminals()).programSide(screen, this.mustGoOn)
      for (const [fd, isWanted] of wants.entries()) if (isWanted) given[fd] = this.side
    } catch (error) {
      await this.handedOver()
      await this.close()
      throw error
    }
  }
  async handedOver(): Promise<void> {
    const { side } = this
    this.side = NONE
    this.held.unclaim()
    if (side !== NONE) await this.process.close(side)
    await this.pipes.handedOver()
  }
  carry(over: Promise<unknown>): Promise<void> {
    return this.pipes.carry(over)
  }
  close(): Promise<void> {
    return this.pipes.close()
  }
  results(): Outputs {
    return this.pipes.results()
  }
}
