/** Which C library may still say a number of its own for the longest arguments. */
import { expect, test } from "bun:test"
import {
  localSysrootIdentity,
  pinnedSysrootIdentity,
  type SysrootIdentity,
} from "../../../scripts/fixture-sysroot.ts"
import { argMaxNote, LAST_WITH_ITS_OWN_LIMIT } from "../../programs/arguments/cases.ts"

const TARGET = "wasm32-wasip1"
const pinned = pinnedSysrootIdentity(TARGET)
const last = { ...pinned, sha256: LAST_WITH_ITS_OWN_LIMIT }

test("only the last release that has its own number may be wrong", () => {
  expect(argMaxNote(last)).toHaveProperty("new")
})
const OTHERS: readonly (readonly [string, SysrootIdentity])[] = [
  ["a library that was built here", localSysrootIdentity(TARGET, import.meta.dir)],
  ["another archive, also with the same tag", { ...last, sha256: "0".repeat(64) }],
]
test.each(OTHERS)("%s has to say the kernel's number", (_, library) => {
  expect(argMaxNote(library)).toEqual({})
})
