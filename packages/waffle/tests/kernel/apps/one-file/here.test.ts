/** A start runs the file that it has opened, whatever others do with names and files meanwhile. */
import { afterAll, expect, test } from "bun:test"
import { CHANGES, SCRIPT_CHANGES } from "./changes.ts"
import {
  COMMAND,
  everyStep,
  EXECS,
  EXECS_SCRIPT,
  HANG_MS,
  rowsOf,
  SCRIPT,
  useSystem,
} from "./world.ts"

await useSystem(afterAll)

const ROWS = rowsOf([COMMAND, EXECS, SCRIPT, EXECS_SCRIPT], CHANGES).concat(
  rowsOf([SCRIPT, EXECS_SCRIPT], SCRIPT_CHANGES),
)
test.each(ROWS)(
  "%s, and at any step %s",
  async (...[, , path, change]) => {
    expect(await everyStep({}, path, change)).toEqual(new Set(change.ends))
  },
  HANG_MS,
)
