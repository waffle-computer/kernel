/** The Worker that answers all lanes is ended while programs wait for it: they end, and nothing of theirs stays. */
import { LANES } from "../../../kernel/lane/runners.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import type { TestRun, Work } from "../runner/test-run.ts"
import type { Script } from "../suites/script-cases.ts"

/** These of `tests/programs/lane/ends.c` wait without another program. */
const WAITS = ["accept", "accept-by-path", "epoll", "eventfd", "inotify"]
/**
 * A shell, whose kernel is in another Worker, kills all of them but one. The page ends the lanes when a killed program stays,
 * and then that one would end with 137 too.
 */
export const KILLED_FROM_OUTSIDE: Script = [
  `ends wait epoll & kept=$!; for what in ${WAITS.join(" ")}; do ends wait $what & all="$all $!"; done; sleep 0.5; kill -9 $all; for one in $all $kept; do [ $one = $kept ] && kill $one; wait $one; echo $?; done; rm socket`,
  "137\n".repeat(WAITS.length).concat("143\n"),
]
/** Long enough for all of them to wait. Those that don't yet are ended too. */
const REST_MS = 500
const OVER_WITHIN_MS = 10_000
const LOOK_MS = 20
const STORM_SECONDS = 10
/** Longest rest between two ends. The programs take about a second, and are to be ended at their later steps too. */
const STORM_REST_MS = 1000
/** The share of Workers that are told before they are ended. */
const MARKS = [1, 0]
const LIMIT_MS = 50_000
/** With a watch of its own, the page's kernel can also close what programs watch with. */
const PAGE_WATCHES = "/tests"
const NEVER_WATCHED =
  "the page's kernel has no type for watched files before the page watches something itself, and throws with the lock when it closes one"

interface Storm {
  readonly failures: readonly string[]
  readonly hit: number
}
/** `path` leads to the programs, all of which run behind a lane. `scripts` are cases of theirs. */
export async function endWorkers(
  run: TestRun,
  lanes: readonly string[],
  path: string,
  scripts: readonly Script[],
): Promise<void> {
  let page!: KernelPage
  const all: { name: string; work: Work; known?: string }[] = MARKS.flatMap((mark) => {
    const how = mark === 1 ? "after it was told" : "at any moment"
    return [
      {
        name: `ends: programs that wait end with it, ${how}`,
        work: () => waitersEnd(page, path, mark === 1, scripts[0]!),
      },
      { name: `ends: again and again, ${how}`, work: () => storm(run, page, mark, scripts) },
    ]
  })
  // The last, because it leaves the page with the lock.
  all.push({
    name: "ends: the same when the page has watched no files",
    work: () => waitersEnd(page, path, true, scripts[0]!),
    known: NEVER_WATCHED,
  })
  const chosen = run.choose(all)
  if (chosen.length === 0) return
  const describe = (): Promise<string> => page.describe()
  for (const { name, work, known } of chosen) {
    page = await KernelPage.open(run)
    await page.boot({ workers: 2, warm: 2, runners: 2, host: { lanes } })
    if (!known) await page.call("watch", PAGE_WATCHES)
    await run.test(name, work, { limitMs: LIMIT_MS, known, describe })
  }
}
async function waitersEnd(
  page: KernelPage,
  path: string,
  isTold: boolean,
  script: Script,
): Promise<string | undefined> {
  const waits = WAITS.map((what) => `${path}/ends wait ${what} &`).join(" ")
  await page.call("begin", `${waits} wait; rm socket; echo all over`)
  await Bun.sleep(REST_MS)
  const early = await page.call<string>("printed")
  if (early !== "") return `they did not wait: ${early}`
  await page.call("kill", LANES, isTold)
  let text = ""
  for (const end = performance.now() + OVER_WITHIN_MS; performance.now() < end;) {
    text = await page.call<string>("printed")
    if (text.includes("status")) break
    await Bun.sleep(LOOK_MS)
  }
  if (!text.startsWith("all over\nstatus 0")) return `the shell printed ${JSON.stringify(text)}`
  await page.call("start", LANES)
  return wrongAfter(page, script)
}
/** What is wrong once there are new lanes: with the output of a program behind one, or with the tables of the kernel, sockets, events and locks. */
async function wrongAfter(page: KernelPage, [script, out]: Script): Promise<string | undefined> {
  const again = await page.sh(script)
  if (again.out !== out) return `afterwards a program prints ${JSON.stringify(again)}`
  const [tables, added] = await Promise.all([
    page.call<string[]>("pageAudit"),
    page.call<string[]>("terminalAudit"),
  ])
  return tables.concat(added).join("\n") || undefined
}
async function storm(
  run: TestRun,
  page: KernelPage,
  mark: number,
  work: readonly Script[],
): Promise<string | undefined> {
  const plan = { seconds: STORM_SECONDS, mark, restMs: STORM_REST_MS, side: 2, inside: 0, work }
  const result = await page.call<Storm>("storm", plan)
  run.log(JSON.stringify(result))
  if (result.failures.length > 0) return result.failures.join("\n")
  if (result.hit === 0) return `no program was ended: ${JSON.stringify(result)}`
  return wrongAfter(page, work[0]!)
}
