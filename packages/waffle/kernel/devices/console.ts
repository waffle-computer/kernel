import { ENXIO, G, Master, PTY_MAJOR, TerminalRow } from "../core.ts"
import { addedTo } from "../core-install.ts"
import type { Feature } from "../feature.ts"
import { CONSOLE } from "./number.ts"

/** A system boots with the console, before any other terminal. One that the page opens after that was closed is the next console. */
const TERMINAL = 0

/** `/dev/console`: the terminal that a booted system begins with. */
export const addConsole: NonNullable<Feature["calls"]> = ({ kernel, devices, deviceStats }) => {
  const { terminals } = addedTo(kernel)
  /** A program may have a terminal of its own with this number. */
  const isThere = (): boolean =>
    kernel.words[G.First] !== 0 && terminals.get(TERMINAL, TerminalRow.Master) === Master.PAGE

  // As on Linux, it never becomes the terminal of a session that way.
  devices.set(CONSOLE, ({ home }, flags, fdFlags) =>
    kernel.update(() =>
      isThere() ? terminals.open(home, TERMINAL, flags, fdFlags, false) : -ENXIO,
    ),
  )
  deviceStats.set(CONSOLE, (out) => {
    if (!isThere()) return
    const { ino } = out
    deviceStats.get(PTY_MAJOR + TERMINAL)?.(out)
    out.ino = ino
    out.rdev = CONSOLE
  })
}
