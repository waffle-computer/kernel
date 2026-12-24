/** The names of terminals in `/dev`, for which the C library and programs look. */
import type { Files } from "../../packages/waffle/kernel/core-ts/combined/files.ts"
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
