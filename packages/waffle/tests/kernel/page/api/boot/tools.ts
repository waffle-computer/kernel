/** What the cases of booted systems share. `first.c` has the program that they begin with. */
import type { BootedTerminal } from "../../../../../kernel/page/types/terminals.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { PTY_MAJOR } from "../../../core.ts"
import { type Place, sleep } from "../case.ts"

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
/** Programs find a terminal by its name. The runtime has to be ready. */
export async function nameTerminal({ files }: Place, terminal: number): Promise<void> {
  await files.patient(() => files.makeDirs("/dev/pts"))
  const path = `/dev/pts/${terminal}`
  const errno = await files.patient(() => files.device(path, PTY_MAJOR + terminal))
  if (errno < 0) throw new Error(`${path}: ${errno}`)
}
/** All that nobody has read yet, once the terminal is over. */
export const outputOf = ({ output }: BootedTerminal): Promise<string> => new Response(output).text()
