import { ROOT_INO } from "../../tables/files.ts"
import { USER } from "../../tables/layout.ts"
import { CONSOLE } from "../../devices/number.ts"
import type { AsRoot } from "./as-root.ts"

const PATH = "/dev/console"

/**
 * Gives a booted system the name of its console. It belongs to the user, as the terminal does, so programs may change its mode.
 * Where it leads is in `kernel/devices/`.
 */
export async function makeConsole(root: AsRoot): Promise<void> {
  const { files } = root
  const { inRust } = files
  if (inRust) return root.made(inRust.system.device(files, PATH, CONSOLE))
  await root.act(PATH, () => files.device(PATH, CONSOLE))
  await root.act(PATH, () => files.chown(ROOT_INO, PATH, USER, USER))
}
