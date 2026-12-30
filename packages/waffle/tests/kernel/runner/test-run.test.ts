/** What the runner writes down when the page says that the kernel's lock was misused, which it says in an error that nobody waits for. */
import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { LOCK_MISUSED } from "../core.ts"
import { scratchTemplate } from "../../../testing/browser-tmpdir.ts"
import type { Plan } from "./plan.ts"
import { readRows } from "./report.ts"
import { answerOf, TestRun, type Watched } from "./test-run.ts"

const root = await mkdtemp(scratchTemplate("test-run-"))
afterAll(() => rm(root, { recursive: true, force: true }))

const MISUSE = `console: ${LOCK_MISUSED}: 1 gives the lock back, and 2 has it`
/** More than what is shown of all that a page says. */
const MANY_LINES = 50
const CRASH_LOOK_MS = 1
let runs = 0

function newRun() {
  const at = join(root, String(runs++))
  const plan = {
    rows: `${at}.jsonl`,
    log: `${at}.log`,
    browserLog: `${at}.browser.log`,
    wanted: [],
    done: [],
  }
  const run = new TestRun(plan as unknown as Plan, undefined as never, CRASH_LOOK_MS)
  return { run, browserLog: plan.browserLog, read: () => readRows(plan.rows) }
}
/** The page says it, and then much else. */
function misuse(run: TestRun): void {
  run.log(MISUSE)
  for (let line = 0; line < MANY_LINES; line++) run.log(`console: line ${line}`)
}
const right = async (): Promise<void> => {}
const browser = (threads: Watched["threads"], isCrashed = false): Watched => ({
  threads,
  hasCrashed: async () => isCrashed,
})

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

test("a case that hangs shows what is known of it, and one who gives no answer is not waited for", async () => {
  const { run, read } = newRun()
  const never = new Promise<string>(() => {})
  const describe = async (): Promise<string> => (await answerOf(never)) ?? "it says nothing"
  await run.test("case", () => never, { limitMs: 1, describe })
  const [result] = read().results
  expect(result!.problem).toStartWith("it did not end in 1 ms. it says nothing")
  expect(await answerOf(Promise.reject(new Error("gone")))).toBe("Error: gone")
})

const never = (): Promise<string> => new Promise(() => {})
test("a case that hangs shows where the browser's threads are, also when its page answers", async () => {
  const { run, read } = newRun()
  run.browsers.push(browser(async () => "one waits"))
  run.browsers.push(browser(() => Promise.reject(new Error("no such process"))))
  await run.test("answers", never, { limitMs: 1, describe: async () => "all is well" })
  await run.test("isn't asked", never, { limitMs: 1 })
  const threads = "one waits\nError: no such process"
  expect(read().results.map(({ problem }) => problem)).toEqual([
    `it did not end in 1 ms. all is well\n${threads}`,
    `it did not end in 1 ms. ${threads}`,
  ])
})

test("nobody looks for the threads of a case that is known to fail, nor of very many", async () => {
  const { run, read } = newRun()
  let looks = 0
  run.browsers.push(browser(async () => `look ${++looks}`))
  await run.test("known", never, { limitMs: 1, known: "nobody knows" })
  expect(looks).toBe(0)
  for (let hang = 0; hang < 10; hang++) await run.test(`hang ${hang}`, never, { limitMs: 1 })
  const { results } = read()
  expect(looks).toBeGreaterThan(1)
  expect(looks).toBeLessThan(results.length - 1)
  expect(results.at(-1)!.problem).toBe("it did not end in 1 ms. ")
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

test("a case that is known to fail doesn't hide a misuse that a Worker answers a call with, and names it once", async () => {
  const { run, read } = newRun()
  const work = async (): Promise<void> => {
    run.log(MISUSE)
    throw new Error(`evaluate: ${LOCK_MISUSED}: 1 gives the lock back, and 2 has it`)
  }
  await run.test("only answered", async () => Promise.reject(new Error(LOCK_MISUSED)), {
    known: "nobody knows",
  })
  await run.test("answered and said", work, { known: "nobody knows" })
  const { results } = read()
  expect(results.map(({ known }) => known)).toEqual([undefined, undefined])
  expect(results[0]!.problem).toBe(`Error: ${LOCK_MISUSED}`)
  expect(results[1]!.problem!.split("\n").slice(0, 2)).toEqual([
    `Error: evaluate: ${LOCK_MISUSED}: 1 gives the lock back, and 2 has it`,
    "The page said:",
  ])
})

test("a misuse in a case is written down at once, for a case that never comes to its end", async () => {
  const { run, read } = newRun()
  await run.test("case", async () => {
    misuse(run)
    expect(read().misuses).toEqual([`in "case": ${MISUSE}`])
  })
  const { misuses, results } = read()
  expect(misuses).toEqual([])
  expect(results[0]!.problem).toStartWith(MISUSE)
})

test("a misuse while no case runs is written down at once, with its place", async () => {
  const { run, read } = newRun()
  misuse(run)
  expect(read().misuses).toEqual([`before the first case: ${MISUSE}`])
  await run.test("one", right)
  await run.test("two", right)
  run.log("console: what came before")
  misuse(run)
  run.over()
  const { misuses, results, isOver } = read()
  expect(misuses).toHaveLength(2)
  expect(misuses[1]).toStartWith(`after "two": ${MISUSE}\n`)
  expect(misuses[1]).toContain("what came before")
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
  expect(read().misuses).toHaveLength(2)
})

test("a misuse in a case counts for that case alone", async () => {
  const { run, read } = newRun()
  await run.test("one", async () => misuse(run))
  await run.test("two", right)
  const { misuses, results } = read()
  expect(misuses).toEqual([])
  expect(results.map(({ problem }) => problem?.split("\n")[0])).toEqual([MISUSE, undefined])
})

const CLOSED = "evaluate: Target page, context or browser has been closed"
test("a case that is wrong says that a page crashed in it, with the browser's last words", async () => {
  const { run, browserLog, read } = newRun()
  await writeFile(
    browserLog,
    "pw:browser <launched> +0ms\npw:browser [pid=7][err] ASSERTION FAILED +9ms\n",
  )
  await run.test("crashes", async () => {
    run.pageCrashed()
    throw new Error(CLOSED)
  })
  await run.test("next", async () => "expected 1, got 2")
  const [crashed, next] = read().results
  const lines = crashed!.problem!.split("\n")
  expect(lines[0]).toBe(`Error: ${CLOSED}`)
  expect(lines[1]).toStartWith("A page crashed at ")
  expect(lines.slice(2)).toEqual(["pw:browser [pid=7][err] ASSERTION FAILED +9ms"])
  expect(next!.problem).toBe("expected 1, got 2")
})

const HOUR_MS = 3_600_000
test("a case whose page has crashed ends at once, and not when its time is over", async () => {
  const { run, browserLog, read } = newRun()
  await writeFile(browserLog, "pw:browser [pid=7][err] ASSERTION FAILED +9ms\n")
  run.browsers.push(browser(() => Promise.reject(new Error("no such process"))))
  run.browsers.push(browser(async () => "It writes its dump", true))
  let recovered = 0
  const recover = async (): Promise<number> => ++recovered
  expect(await run.test("case", never, { limitMs: HOUR_MS, recover })).toBe(false)
  expect(recovered).toBe(1)
  const [first, threads, crashed, words] = read().results[0]!.problem!.split("\n")
  expect(first).toBe("the page's process crashed and writes its dump. Error: no such process")
  expect(threads).toBe("It writes its dump")
  expect(crashed).toStartWith("A page crashed at ")
  expect(words).toContain("ASSERTION FAILED")
})
test("nobody looks for a crash in a case that makes one, nor after a case", async () => {
  const { run, read } = newRun()
  let looks = 0
  const hasCrashed = async (): Promise<boolean> => ++looks > 0
  run.browsers.push({ threads: async () => "", hasCrashed })
  const long = (): Promise<void> => Bun.sleep(20 * CRASH_LOOK_MS)
  expect(await run.test("crashes", long, { limitMs: HOUR_MS, crashes: true })).toBe(true)
  await run.test("short", right, { limitMs: HOUR_MS })
  await long()
  expect(looks).toBe(0)
  expect(read().results.map(({ problem }) => problem)).toEqual([undefined, undefined])
})
test("a case may end a page on purpose", async () => {
  const { run, read } = newRun()
  expect(await run.test("case", async () => run.pageCrashed())).toBe(true)
  expect(read().results[0]!.problem).toBeUndefined()
})
