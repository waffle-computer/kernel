/** The files are on a disk, which has to bring each block when somebody wants it. */
import { afterAll, expect, test } from "bun:test"
import { CHANGES } from "./changes.ts"
import {
  everyStep,
  EXECS,
  HANG_MS,
  rowsOf,
  SPAWNS_SCRIPT,
  SPAWNS_SECOND,
  useSystem,
} from "./world.ts"

await useSystem(afterAll)

// Its answers come after a turn of the event loop, and the programs wait for them. So there are more steps, and not always the same.
test.each(rowsOf([EXECS, SPAWNS_SECOND, SPAWNS_SCRIPT], CHANGES))(
  "%s from a disk that forgets, and at any step %s",
  async (...[, , path, change]) => {
    const seen = await everyStep({ disk: true }, path, change)
    expect(change.ends).toEqual(expect.arrayContaining(Array.from(seen)))
  },
  HANG_MS,
)
