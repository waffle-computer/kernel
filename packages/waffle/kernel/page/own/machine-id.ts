/** `/etc/machine-id`: a name for this computer, as `machine-id(5)` says. */
import type { AsRoot } from "./as-root.ts"

export const MACHINE_ID = "/etc/machine-id"
const MODE = 0o644

/** Writes only what isn't there yet, so a volume that has the same one is not changed by a start. */
export async function nameMachine(root: AsRoot, id: string): Promise<void> {
  const { files } = root
  const file = { path: MACHINE_ID, bytes: new TextEncoder().encode(`${id}\n`), mode: MODE }
  await root.made(files.inRust.system.texts(files, [file], true))
}
