/** Names of terminals in `/dev`. */
import type { Files } from "../combined/files.ts"
import { MAX_TERMINALS } from "../combined/kernel/layout.ts"
import { PTY_MAJOR } from "./kernel/tty.ts"
import { PTMX } from "./terminal-calls.ts"

export function addDevices(files: Files): void {
  files.makeDirs("/dev/pts")
  files.device("/dev/ptmx", PTMX)
  // Every number has a name from the start. One that no terminal has can't be opened.
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) files.device(`/dev/pts/${terminal}`, PTY_MAJOR + terminal)
}
