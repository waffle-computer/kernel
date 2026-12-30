import { ENXIO } from "../abi/wire.ts"
import { G } from "../tables/layout.ts"
import { Master, PTY_MAJOR, Y as TerminalRow } from "../tables/terminal.ts"
import { addedTo } from "../core-install.ts"
import type { Feature } from "../feature.ts"
import { CONSOLE, CONSOLE_TERMINAL } from "./number.ts"

/** `/dev/console`: the terminal that a booted system begins with. */
export const addConsole: NonNullable<Feature["calls"]> = ({ kernel, devices, deviceStats }) => {
  // Rust resolves the device and its metadata in the same calls as other terminal names.
  if (kernel.pageCore || kernel.core) return
  const { terminals } = addedTo(kernel)
  /** After the console was closed, a program may have a terminal of its own with this number. */
  const isThere = (): boolean =>
    kernel.words[G.First] !== 0 &&
    terminals.get(CONSOLE_TERMINAL, TerminalRow.Master) === Master.PAGE

  // As on Linux, it never becomes the terminal of a session that way.
  devices.set(CONSOLE, ({ home }, flags, fdFlags) =>
    kernel.update(() =>
      isThere() ? terminals.open(home, CONSOLE_TERMINAL, flags, fdFlags, false) : -ENXIO,
    ),
  )
  deviceStats.set(CONSOLE, (out) => {
    if (!isThere()) return
    const { ino } = out
    deviceStats.get(PTY_MAJOR + CONSOLE_TERMINAL)?.(out)
    out.ino = ino
    out.rdev = CONSOLE
  })
}
