/** `/etc/machine-id`: a name for this computer, as `machine-id(5)` says. */
import { OpenFlag, ROOT_INO, Errno } from "../../tables/files.ts"
import type { AsRoot } from "./as-root.ts"
import { KernelError } from "../../tables/kernel-error.ts"

const FOLDER = "/etc"
export const MACHINE_ID = `${FOLDER}/machine-id`
const MODE = 0o644

/** Writes only what isn't there yet, so a volume that has the same one is not changed by a start. */
export async function nameMachine(root: AsRoot, id: string): Promise<void> {
  const { files } = root
  const bytes = new TextEncoder().encode(`${id}\n`)
  const { inRust } = files
  if (inRust) {
    const file = { path: MACHINE_ID, bytes, mode: MODE }
    return root.made(inRust.system.texts(files, [file], true))
  }
  if (await hasName(root, bytes)) return
  await root.act(FOLDER, () => files.makeDirs(FOLDER))
  const flags = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.TRUNC
  const open = (): number => files.open(ROOT_INO, MACHINE_ID, flags, MODE)
  await root.using(MACHINE_ID, open, (handle) =>
    root.act(MACHINE_ID, () => files.write(handle, bytes, 0)),
  )
}
async function hasName(root: AsRoot, wanted: Uint8Array): Promise<boolean> {
  const files = root.comparison
  // One byte more, so that a longer one is another one.
  const bytes = new Uint8Array(wanted.length + 1)
  const open = (): number => files.open(ROOT_INO, MACHINE_ID, OpenFlag.READ, 0)
  try {
    const count = await root.using(MACHINE_ID, open, (handle) =>
      root.act(MACHINE_ID, () => files.read(handle, bytes, 0)),
    )
    return count === wanted.length && wanted.every((byte, at) => byte === bytes[at])
  } catch (error) {
    if (error instanceof KernelError && error.errno === Errno.NOENT) return false
    throw error
  }
}
