/** A key that the page itself writes into the tables, as it will when it draws the terminal. `delay-ops.ts` sends one as a message. */
import { I, MAX_TERMINALS, PIPE_BASE, T } from "../../packages/waffle/kernel/tables/layout.ts"
import { inTypeScript } from "../../packages/waffle/kernel/page/own/page-in-typescript.ts"
import type { System } from "../../packages/waffle/kernel/page/system.ts"

const KEY = new Uint8Array([120])
const { port1, port2 } = new MessageChannel()
const turn = (): Promise<void> => new Promise((resolve) => {
  port1.onmessage = () => resolve()
  port2.postMessage(0)
})
/** Until the program at the first terminal has written something back, whoever reads that. */
export async function pageKey({ kernel, core }: System): Promise<void> {
  const terminal = Array.from({ length: MAX_TERMINALS }, (_, row) => row).find((row) => kernel.terminalWord(row, T.State) !== 0)
  if (terminal === undefined) throw new Error("no terminal is open")
  const written = PIPE_BASE + kernel.terminalWord(terminal, T.Output) * I.WORDS + I.Head
  const before = Atomics.load(kernel.words, written)
  // The page never waits here, so it needs no process of its own.
  const count = core
    ? core.terminals.type(terminal, KEY)
    : inTypeScript(kernel).writePipe(0, kernel.terminalWord(terminal, T.Input), true, KEY)
  if (count !== KEY.length) throw new Error(`the terminal takes no key: ${count}`)
  while (Atomics.load(kernel.words, written) === before) await turn()
}
