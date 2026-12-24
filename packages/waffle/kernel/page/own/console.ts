import { CONSOLE } from "../../devices/number.ts"
import type { AsRoot } from "./as-root.ts"

const PATH = "/dev/console"

/** Gives a booted system the name of its console. Where it leads, and whose it is, is in `kernel/devices/`. */
export async function makeConsole(root: AsRoot): Promise<void> {
  await root.act(PATH, () => root.files.device(PATH, CONSOLE))
}
