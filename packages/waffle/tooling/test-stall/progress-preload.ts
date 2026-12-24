import { appendFileSync } from "node:fs"
import { afterAll, afterEach, beforeEach } from "bun:test"
import { limitMemory } from "./test-memory.ts"

/**
 * Preloaded by `supervisor.ts`, with `--parallel` before each file: limits the memory of the test processes, see
 * `test-memory.ts`. And marks each test's start and end, with this process id and test file, in the file
 * `WAFFLE_TEST_PROGRESS` names, if there is one.
 */
limitMemory(afterAll)

const progress = process.env.WAFFLE_TEST_PROGRESS
if (progress) {
  const mark = (sign: string) =>
    appendFileSync(progress, `${sign} ${process.pid} ${Date.now()} ${Bun.main}\n`)
  beforeEach(() => mark("+"))
  afterEach(() => mark("-"))
}
