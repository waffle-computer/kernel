/**
 * Tests that need programs which this repository doesn't have. They are left out until variables name the programs, see
 * `places.ts`. In CI nobody would notice that, so there it is a mistake.
 */
import { test } from "bun:test"
import { Core, coreNamed } from "./core/builds.ts"
import { RELEASE } from "./places.ts"

if (process.env.CI && RELEASE === "")
  throw new Error(
    "Tests would be left out: write what `fetch-programs.ts` prints into the environment",
  )

export const testReleased = test.skipIf(RELEASE === "")
const isInRust = coreNamed(process.env.LAB_CORE) !== Core.TYPESCRIPT
/** For what only one version of the core does. */
export const testInRust = isInRust ? testReleased : test.skip
export const testInTypeScript = isInRust ? test.skip : testReleased
