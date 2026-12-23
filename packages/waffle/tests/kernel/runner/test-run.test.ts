/** What the runner writes down when the page says that the kernel's lock was misused, which it says in an error that nobody waits for. */
import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { LOCK_MISUSED } from "../../../../../lab/files/src/shared/lock.ts"
import { scratchTemplate } from "../../../testing/browser-tmpdir.ts"
import type { Plan } from "./plan.ts"
import { readRows } from "./report.ts"
import { TestRun } from "./test-run.ts"

const root = await mkdtemp(scratchTemplate("test-run-"))
afterAll(() => rm(root, { recursive: true, force: true }))

const MISUSE = `console: ${LOCK_MISUSED}: 1 gives the lock back, and 2 has it`
/** More than what is shown of all that a page says. */
const MANY_LINES = 50
let runs = 0

function newRun() {
  const at = join(root, String(runs++))
  const plan = { rows: `${at}.jsonl`, log: `${at}.log`, wanted: [], done: [] }
  const run = new TestRun(plan as unknown as Plan, undefined as never)
  return { run, read: () => readRows(plan.rows) }
}
/** The page says it, and then much else. */
function misuse(run: TestRun): void {
  run.log(MISUSE)
  for (let line = 0; line < MANY_LINES; line++) run.log(`console: line ${line}`)
}
const right = async (): Promise<void> => {}

test("a case that is wrong for another reason names the misuse too", async () => {
  const { run, read } = newRun()
  const isRight = await run.test("case", async () => {
    misuse(run)
    return "expected 1, got 2"
  })
  expect(isRight).toBe(false)
  const [result] = read().results
  expect(result!.problem).toStartWith(`expected 1, got 2\n${MISUSE}\n`)
})

test("a case that is known to fail doesn't hide a misuse", async () => {
  const { run, read } = newRun()
  const work = async (): Promise<string> => {
    misuse(run)
    return "as always"
  }
  await run.test("case", work, { known: "nobody knows" })
  const [result] = read().results
  expect(result!.problem).toContain(MISUSE)
  expect(result!.known).toBeUndefined()
})

test("a misuse while no case runs is written down at once, with its place", async () => {
  const { run, read } = newRun()
  misuse(run)
  expect(read().outside).toEqual([`before the first case: ${MISUSE}`])
  await run.test("one", right)
  await run.test("two", right)
  run.log("console: what came before")
  misuse(run)
  run.over()
  const { outside, results, isOver } = read()
  expect(outside).toHaveLength(2)
  expect(outside[1]).toStartWith(`after "two": ${MISUSE}\n`)
  expect(outside[1]).toContain("what came before")
  expect(results.map(({ problem }) => problem)).toEqual([undefined, undefined])
  expect(isOver).toBe(true)
})

test("many misuses in a row are written down once for each time between two cases", async () => {
  const { run, read } = newRun()
  misuse(run)
  misuse(run)
  await run.test("one", right)
  misuse(run)
  misuse(run)
  expect(read().outside).toHaveLength(2)
})

test("a misuse in a case counts for that case alone", async () => {
  const { run, read } = newRun()
  await run.test("one", async () => misuse(run))
  await run.test("two", right)
  const { outside, results } = read()
  expect(outside).toEqual([])
  expect(results.map(({ problem }) => problem?.split("\n")[0])).toEqual([MISUSE, undefined])
})
