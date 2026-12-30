/** A key that the page itself writes into the tables, as it will when it draws the terminal. `delay-ops.ts` sends one as a message. */
import { MAX_TERMINALS, T } from "../../packages/waffle/kernel/tables/layout.ts"
import { L } from "../../packages/waffle/kernel/tables/terminal.ts"
import { addedTo } from "../../packages/waffle/kernel/core-install.ts"
import { inTypeScript } from "../../packages/waffle/kernel/page/own/page-in-typescript.ts"
import type { System } from "../../packages/waffle/kernel/page/system.ts"

const KEY = new Uint8Array([120])
const { port1, port2 } = new MessageChannel()
const turn = (): Promise<void> => new Promise((resolve) => {
  port1.onmessage = () => resolve()
  port2.postMessage(0)
})
/** Until the first terminal has published output, even if its reader has already drained the echo. */
export async function pageKey({ kernel, core }: System): Promise<void> {
  const terminal = Array.from({ length: MAX_TERMINALS }, (_, row) => row).find((row) => kernel.terminalWord(row, T.State) !== 0)
  if (terminal === undefined) throw new Error("no terminal is open")
  const tables = core?.terminals ?? addedTo(inTypeScript(kernel)).terminals
  const shown = (): number => kernel.terminalWord(terminal, T.Rules + L.Shown)
  const before = shown()
  // The page never waits here, so it needs no process of its own.
  const count = tables.type(terminal, KEY)
  if (count !== KEY.length) throw new Error(`the terminal takes no key: ${count}`)
  while (shown() === before) await turn()
}
