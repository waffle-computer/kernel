/** `/etc/machine-id`: a name for this computer, as `machine-id(5)` says. */
import { StoreErrno as Errno } from "../../../core.ts"
import { KernelError } from "../../own/process.ts"
import type { PageStore } from "../../own/store.ts"

const FOLDER = "/etc"
export const MACHINE_ID = `${FOLDER}/machine-id`

/** Writes only what isn't there yet, so a volume that has the same one is not changed by a start. */
export async function nameMachine(store: PageStore, id: string): Promise<void> {
  const text = `${id}\n`
  if ((await readText(store)) === text) return
  await store.makeDirs(FOLDER)
  await store.write(MACHINE_ID, new TextEncoder().encode(text))
}
async function readText(store: PageStore): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await store.read(MACHINE_ID))
  } catch (error) {
    if (error instanceof KernelError && error.errno === Errno.NOENT) return undefined
    throw error
  }
}
