/** Tests that need programs which this repository doesn't have. They are left out until a variable names them, see `places.ts`. */
import { test } from "bun:test"
import { FIXTURES, FORK_TOOL, GUESTS, PROGRAMS, RELEASE } from "./places.ts"

export const testPrograms = test.skipIf(PROGRAMS === "" || GUESTS === "")
export const testReleased = test.skipIf(RELEASE === "")
export const testSplit = test.skipIf(RELEASE === "" || FORK_TOOL === "")
export const testFixture = test.skipIf(FIXTURES === "")
