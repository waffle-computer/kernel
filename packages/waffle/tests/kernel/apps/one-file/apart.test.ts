/** One Worker looks at the file of a program, and another one starts it. */
import { expect, test } from "bun:test"
import { ETXTBSY } from "../../../../kernel/abi/wire.ts"
import { Signal } from "../../../../kernel/tables/layout.ts"
import { CHANGES } from "./changes.ts"
import { LOOKED_AT } from "./programs.ts"
import {
  everyStepIn,
  EXECS,
  HANG_MS,
  KILLED,
  NOTHING,
  rowsOf,
  SPAWNS,
  type World,
  world,
} from "./world.ts"

/** The steps of each Worker in every start that something happened in, one row per start. The starts around those count for nothing. */
function watchSteps(made: World): { readonly watched: World; readonly rows: number[][] } {
  const rows: number[][] = []
  const run: World["run"] = async (dir, path, deed, step) => {
    const before = made.steps.slice()
    const end = await made.run(dir, path, deed, step)
    if (deed !== NOTHING) rows.push(made.steps.map((taken, worker) => taken - before[worker]!))
    return end
  }
  return { watched: { ...made, run }, rows }
}

// The old program is gone when another Worker finds that somebody has written to the file, so nobody can be told.
test.each(rowsOf([EXECS, SPAWNS], CHANGES))(
  "%s, which another Worker starts, and at any step %s",
  async (...[, , path, change]) => {
    const isWritten = change.ends.includes(ETXTBSY)
    // The spawning parent exits with the value from waitid. With exec the starter itself dies.
    const death = path === EXECS[1] ? KILLED : Signal.KILL
    const allowed = change.ends.concat(isWritten ? death : [])
    const { watched, rows } = watchSteps(await world({ isApart: true }))
    const seen = await everyStepIn(watched, path, change)
    expect(allowed).toEqual(expect.arrayContaining(Array.from(seen)))
    expect(seen.has(isWritten ? death : LOOKED_AT)).toBe(true)
    // Without the steps of the second Worker those of the first give the same ends.
    expect(rows.length).toBeGreaterThan(1)
    expect(rows.filter((steps) => steps.length !== 2 || steps.includes(0))).toEqual([])
  },
  HANG_MS,
)
