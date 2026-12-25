/** What the cases of booted systems share. `first.c` has the program that they begin with. */
import type { BootedTerminal } from "../../../../../kernel/page/types/terminals.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { sleep } from "../case.ts"

export const FIRST = "/usr/bin/first"
/** Its first argument: it prints that many letters, and ends in some way. */
export const LETTERS = "letters"
/** There as soon as it has printed them. */
export const NOTE = "/tmp/printed"
export const MOST_TERMINALS = 32
export const STOPPED = { kind: "stopped" }
const LOOK_MS = 5

export async function hasPrinted({ filesystem }: Runtime): Promise<void> {
  while ((await filesystem.readText(NOTE)) === undefined) await sleep(LOOK_MS)
}
/** All that nobody has read yet, once the terminal is over. */
export const outputOf = ({ output }: BootedTerminal): Promise<string> => new Response(output).text()
