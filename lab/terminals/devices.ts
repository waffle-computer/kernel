/** Files that the C library and programs look for: the names of terminals in `/dev`, and who answers for the names of computers. */
import type { Files } from "../../packages/waffle/kernel/core-ts/combined/files.ts"
import { newStat, ROOT_INO } from "../../packages/waffle/kernel/core-ts/files/src/store.ts"
import { MAX_TERMINALS } from "../../packages/waffle/kernel/core-ts/combined/kernel/layout.ts"
import { PTY_MAJOR } from "../../packages/waffle/kernel/core-ts/terminals/kernel/tty.ts"
import { PTMX } from "../../packages/waffle/kernel/core-ts/terminals/terminal-calls.ts"

export async function addDevices(files: Files): Promise<void> {
  const add = async (path: string, rdev: number): Promise<void> => {
    const errno = await files.patient(() => files.device(path, rdev))
    if (errno < 0) throw new Error(`${path}: ${errno}`)
  }
  await files.patient(() => files.makeDirs("/dev/pts"))
  await add("/dev/ptmx", PTMX)
  // Every number has a name from the start. One that no terminal has can't be opened.
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) await add(`/dev/pts/${terminal}`, PTY_MAJOR + terminal)
}

/** The same as main has them. Without the first, programs would ask the name server for `localhost`. */
const NAME_FILES = {
  "/etc/hosts": "127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n",
  "/etc/resolv.conf": "nameserver 127.0.0.1\noptions timeout:5 attempts:2\n",
}
/** Files that are there already stay as they are. */
export async function addNameFiles(files: Files): Promise<void> {
  const found = newStat()
  for (const [path, text] of Object.entries(NAME_FILES)) {
    const errno = await files.patient(() => files.stat(ROOT_INO, path, true, found))
    if (errno !== 0) await files.put(path, new TextEncoder().encode(text))
  }
}
