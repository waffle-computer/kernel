/** What a program calls at its terminal, whichever core the kernel has. */
import { Access, WORD_BYTES } from "../../../../kernel/tables/layout.ts"
import type { Ioctl } from "../../../../kernel/tables/termios.ts"
import { type Kernel, newRead, type Terminals } from "../../../kernel/core.ts"
import { AtTerminalInRust } from "../../rust/at-terminal.ts"
import type { Writer } from "./plan.ts"
import { FD, type Tables, TERMINAL } from "./tables.ts"

/** What a try has read. */
export interface Got {
  /** So many bytes, or an errno below 0. */
  readonly count: number
  /** The call keeps them and waits for more. */
  readonly goesOn: boolean
}
/**
 * A program makes one call at a time, and tries it until it has an answer. `WOULD_BLOCK` says that it has to wait first, until
 * somebody wakes it or the time is `until`.
 */
export interface TerminalCalls {
  readonly until: number
  /** A call begins. It prints so many bytes. */
  begin(bytes?: number): void
  /** It is over, or a signal breaks it off. */
  end(): void
  /** Prints from `done` on, as much as there is room for. How many bytes that was, or an errno below 0. */
  write(bytes: Uint8Array, done: number): number
  read(into: Uint8Array): Got
  /** `told` is for the terminal. Without it, `argument` goes with the request. 0, or an errno below 0. */
  ask(asked: Ioctl, told: Int32Array | undefined, argument: number): number
  /** Waits until there is room to print. */
  pollRoom(): number
}

class InTypeScript implements TerminalCalls {
  private state = newRead()
  private readonly file: number
  constructor(
    private readonly kernel: Kernel,
    private readonly terminals: Terminals,
    private readonly slot: number,
    private readonly writer: Writer | undefined,
  ) {
    this.file = kernel.file(slot, FD)
  }
  get until(): number {
    return this.state.until
  }
  begin(): void {
    this.state = newRead()
  }
  /** Whoever breaks off a read is on the way out, and that ends the read. */
  end(): void {
    const { terminals, slot } = this
    if (terminals.isWriting(slot, TERMINAL)) terminals.endWrite(slot, TERMINAL)
  }
  /** Each step hands over one piece of the call, and says whether there are others. */
  write(bytes: Uint8Array, done: number): number {
    const { terminals, slot, file, writer } = this
    const { piece, polls } = writer!
    const end = Math.min(bytes.length, done + piece - (done % piece))
    return terminals.write(slot, file, polls, bytes.subarray(done, end), end < bytes.length)
  }
  read(into: Uint8Array): Got {
    const { terminals, slot, file, state } = this
    return { count: terminals.read(slot, file, false, into, state), goesOn: false }
  }
  ask(asked: Ioctl, told: Int32Array | undefined, argument: number): number {
    const { terminals, slot, file } = this
    const words = told ?? new Int32Array()
    const view = new DataView(new ArrayBuffer(words.length * WORD_BYTES))
    for (const [i, word] of words.entries()) view.setInt32(i * WORD_BYTES, word, true)
    return terminals.ioctl(slot, file, asked, told ? 0 : argument, view)
  }
  pollRoom(): number {
    return this.kernel.poll(this.slot, [{ fd: FD, want: Access.Write, revents: 0 }], false)
  }
}
/** `again` hears that a call has waited for the lock and is made once more. `writer` is what the program prints, if it does. */
export function terminalCallsFor(
  { kernel, terminals }: Tables,
  slot: number,
  again: () => void,
  writer?: Writer,
): TerminalCalls {
  if (!terminals) return new AtTerminalInRust(kernel, slot, FD, again)
  return new InTypeScript(kernel, terminals, slot, writer)
}
