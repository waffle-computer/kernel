/** The tests of `tests/page/terminals` as cases for a real browser. There, `bun:test` is `bun-test.ts`. */
import "../../../../page/terminals/terminals.test.ts"
import type { PageCase } from "../case.ts"
import { registered } from "./bun-test.ts"

const PASSED = "passed"
export const pageTests: readonly PageCase[] = registered.map(({ name, run }) => ({
  name,
  right: PASSED,
  async got(place) {
    // A page has one runtime at a time, and each test makes its own.
    await place.runtime.dispose()
    await run()
    return PASSED
  },
}))
