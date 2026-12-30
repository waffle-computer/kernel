/** One Worker looks at the file of a program, and another one starts it. */
import { expect, test } from "bun:test"
import { ETXTBSY } from "../../../../kernel/abi/wire.ts"
import { Signal } from "../../../../kernel/tables/layout.ts"
import { CHANGES } from "./changes.ts"
import { LOOKED_AT } from "./programs.ts"
import { everyStep, EXECS, HANG_MS, KILLED, rowsOf, SPAWNS } from "./world.ts"

// The old program is gone when another Worker finds that somebody has written to the file, so nobody can be told.
test.each(rowsOf([EXECS, SPAWNS], CHANGES))(
  "%s, which another Worker starts, and at any step %s",
  async (...[, , path, change]) => {
    const isWritten = change.ends.includes(ETXTBSY)
    // The spawning parent exits with the value from waitid. With exec the starter itself dies.
    const death = path === EXECS[1] ? KILLED : Signal.KILL
    const allowed = change.ends.concat(isWritten ? death : [])
    const seen = await everyStep({ isApart: true }, path, change)
    expect(allowed).toEqual(expect.arrayContaining(Array.from(seen)))
    expect(seen.has(isWritten ? death : LOOKED_AT)).toBe(true)
  },
  HANG_MS,
)
