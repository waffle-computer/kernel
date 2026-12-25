/**
 * Tests that need programs which this repository doesn't have. They are left out until variables name the programs, see
 * `places.ts`. In CI nobody would notice that, so there it is a mistake.
 */
import { test } from "bun:test"
import { RELEASE } from "./places.ts"

if (process.env.CI && RELEASE === "")
  throw new Error(
    "Tests would be left out: write what `fetch-programs.ts` prints into the environment",
  )

export const testReleased = test.skipIf(RELEASE === "")
