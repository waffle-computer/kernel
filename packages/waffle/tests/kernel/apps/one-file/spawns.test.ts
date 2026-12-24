/** `posix_spawn` runs the file that it has opened, whatever others do with names and files meanwhile. */
import { afterAll, expect, test } from "bun:test"
import { CHANGES, FIRST_CHANGE, NONE_CHANGE, SCRIPT_CHANGES } from "./changes.ts"
import {
  everyStep,
  HANG_MS,
  rowsOf,
  SPAWNS,
  SPAWNS_FIRST,
  SPAWNS_SCRIPT,
  SPAWNS_SECOND,
  useSystem,
} from "./world.ts"

await useSystem(afterAll)

const MOVES = rowsOf([SPAWNS_SCRIPT], SCRIPT_CHANGES).concat(rowsOf([SPAWNS_SECOND], [NONE_CHANGE]))
test.each(MOVES)(
  "%s, and at any step %s",
  async (...[, , path, change]) => {
    expect(await everyStep({}, path, change)).toEqual(new Set(change.ends))
  },
  HANG_MS,
)
// The parent has the program compiled before there is a child, which then looks again. So nothing is left to read after its last look.
const LAST_LOOKS = rowsOf([SPAWNS, SPAWNS_SECOND, SPAWNS_SCRIPT], CHANGES).concat(
  rowsOf([SPAWNS_FIRST], [FIRST_CHANGE]),
)
test.each(LAST_LOOKS)(
  "%s, and at any step %s",
  async (...[, , path, change]) => {
    expect(await everyStep({}, path, change)).toEqual(new Set([change.ends[0]]))
  },
  HANG_MS,
)
