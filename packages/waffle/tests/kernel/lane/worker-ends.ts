/** The Worker that answers all lanes is ended while programs wait for it: they end, and nothing of theirs stays. */
import type { ConsoleMessage } from "playwright"
import { LANES } from "../../../kernel/core.ts"
import { OtherLocks } from "../../../kernel/page/needs-reload.ts"
import { adapterPathOf } from "../adapters/folder.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { CLEAR } from "../runner/page.ts"
import type { TestRun, Work } from "../runner/test-run.ts"
import type { Script } from "../suites/script-cases.ts"

/** These of `tests/programs/lane/ends.c` wait without another program. */
const WAITS = ["accept", "accept-by-path", "epoll", "eventfd", "inotify"]
/** Each of them writes a number to descriptor 9 right before it waits. */
const SAID_BYTES = (WAITS.length + 1) * Int32Array.BYTES_PER_ELEMENT
/**
 * A shell, whose kernel is in another Worker, kills all of them but one, once all have said that they are about to wait. The page ends
 * the lanes when a killed program stays, and then that one would end with 137 too.
 */
export const KILLED_FROM_OUTSIDE: Script = [
  `>said; ends wait epoll 9>>said & kept=$!; for what in ${WAITS.join(" ")}; do ends wait $what 9>>said & all="$all $!"; done; until [ $(wc -c <said) -ge ${SAID_BYTES} ]; do sleep 0.05; done; sleep 0.1; kill -9 $all; for one in $all $kept; do [ $one = $kept ] && kill $one; wait $one; echo $?; done; rm socket said`,
  "137\n".repeat(WAITS.length).concat("143\n"),
]
/** Once all of them are in their lanes, long enough for them to wait. Those that don't yet are ended too. */
const REST_MS = 500
const OVER_WITHIN_MS = 10_000
/** A process that the Worker for lanes has, in what the page tells about all of them. */
const IN_LANE = new RegExp(`, Worker ${LANES},`, "g")
const LOOK_MS = 20
const STORM_SECONDS = 10
/** Longest rest between two ends. The programs take about a second, and are to be ended at their later steps too. */
const STORM_REST_MS = 1000
/** The share of Workers that are told before they are ended. */
const MARKS = [1, 0]
const LIMIT_MS = 50_000
/** Workers that wait for the next program with each adapter. */
const SPARE = 2

interface EndCases {
  /** For the programs in `path`. */
  readonly scripts: readonly Script[]
  /** Starts a program that never stops to ring, and goes on once it does. Its number is in `$!`. */
  readonly ringer: string
}
interface Storm {
  readonly failures: readonly string[]
  readonly right: number
  readonly hit: number
}
/** `path` leads to the programs, all of which run behind a lane. */
export async function endWorkers(
  run: TestRun,
  lanes: readonly string[],
  path: string,
  { scripts, ringer }: EndCases,
): Promise<void> {
  const usual = scripts[0]!
  const waiting = SPARE * new Set(lanes.map(adapterPathOf)).size
  let page!: KernelPage
  const all = MARKS.flatMap((mark): { name: string; work: Work }[] => {
    const how = mark === 1 ? "after it was told" : "at any moment"
    return [
      {
        name: `ends: programs that wait end with it, ${how}`,
        work: () => waitersEnd(page, path, mark === 1, usual),
      },
      {
        name: `ends: new lanes work after a program that never stops to ring, ${how}`,
        work: () => ringerEnds(page, mark === 1, { ringer, usual, waiting }),
      },
      { name: `ends: again and again, ${how}`, work: () => storm(run, page, mark, scripts) },
    ]
  }).concat(
    {
      name: "ends: a program that it has just compiled and started runs all the same",
      work: () => startedRuns(page, path, usual),
    },
    {
      name: "ends: a script that has not begun counts as a failure, unless something ended it",
      work: () => neverBegins(page),
    },
    {
      name: "ends: after the site's data was cleared, programs run or the page asks for a reload",
      work: () => runAfterClear(page),
    },
  )
  const chosen = run.choose(all)
  if (chosen.length === 0) return
  page = await KernelPage.open(run)
  const describe = (): Promise<string> => page.describe()
  for (const { name, work } of chosen) {
    await page.again({ workers: 2, warm: 2, runners: SPARE, host: { lanes } })
    await run.test(name, work, { limitMs: LIMIT_MS, describe })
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
  if (!(await haveLanes(page, WAITS.length))) return "they did not all get a lane"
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
/** Nobody else has compiled `echo` on this page. */
async function startedRuns(
  page: KernelPage,
  path: string,
  script: Script,
): Promise<string | undefined> {
  const starts = `${path}/starts`
  // From here on `starts` itself is compiled, and has its Worker.
  await page.sh(`${starts} nothing`)
  // The shell goes on as `starts`. To fork, it could need its copies from the page, which waits for it.
  if (!(await page.call<boolean>("beginAndLose", `${starts} echo hello`, "echo")))
    return "it did not come into the queue"
  const isOver = await isSoon(async () => (await page.call<string>("printed")).includes("status"))
  const text = await page.call<string>("printed")
  if (!isOver) return `whoever reads what it prints still waits, and has ${JSON.stringify(text)}`
  if (text !== `hello\nstatus ${KILLED} `) return `the shell printed ${JSON.stringify(text)}`
  await page.call("start", LANES)
  return wrongAfter(page, script)
}
interface RingerCase {
  readonly ringer: string
  readonly usual: Script
  /** How many Workers wait for a program when none runs. */
  readonly waiting: number
}
async function ringerEnds(
  page: KernelPage,
  isTold: boolean,
  { ringer, usual, waiting }: RingerCase,
): Promise<string | undefined> {
  const ready = "rings\n"
  await page.call("begin", `${ringer}; echo rings; wait $!; echo $?`)
  if (!(await isSoon(async () => (await page.call<string>("printed")) === ready)))
    return "it did not begin"
  await page.call("kill", LANES, isTold)
  await page.call("start", LANES)
  const wrong = await wrongAfter(page, usual)
  if (wrong) return wrong
  const text = await page.call<string>("printed")
  // The shell itself says "Killed", to its errors.
  if (text !== `${ready}137\nstatus 0 Killed\n`) return `the shell printed ${JSON.stringify(text)}`
  const isAlone = await isSoon(async () => (await livingRunners(page)) === waiting)
  return isAlone ? undefined : "a Worker of the old lanes is still there"
}
/** More programs than there are Workers from before. */
const AFTER_CLEAR = "for i in 1 2 3 4 5 6; do jsguest -e 0; echo $?; done"
const [RAN, CANNOT_START] = ["0", "126"]
/** Chromium then gives new Workers other Web Locks than the page has, which can't tell whether they live. */
async function runAfterClear(page: KernelPage): Promise<string | undefined> {
  const said: string[] = []
  const listen = (message: ConsoleMessage): void => void said.push(message.text())
  page.tab.page.on("console", listen)
  try {
    await page.tab.evaluate((path: string) => fetch(path).then(() => {}), `/${CLEAR}`)
    const { out, err } = await page.sh(AFTER_CLEAR)
    const asksForReload = said.some((text) => text.includes(new OtherLocks().message))
    const right = asksForReload ? [RAN, CANNOT_START] : [RAN]
    const isRight = out
      .trim()
      .split("\n")
      .every((status) => right.includes(status))
    return isRight ? undefined : `${JSON.stringify([out, err])}, the page said ${said.join("\n")}`
  } finally {
    page.tab.page.off("console", listen)
  }
}
/** Each Worker for one program has a Web Lock for as long as it lives. */
const livingRunners = (page: KernelPage): Promise<number> =>
  page.tab.evaluate(async () => {
    const { held = [] } = await navigator.locks.query()
    return held.filter(({ name }) => name?.includes("-lane-")).length
  }, undefined)
async function isSoon(isSo: () => Promise<boolean>): Promise<boolean> {
  for (const end = performance.now() + OVER_WITHIN_MS; performance.now() < end;) {
    if (await isSo()) return true
    await Bun.sleep(LOOK_MS)
  }
  return false
}
/** Whether so many processes are in lanes soon. One that comes only when the Worker is gone would wait for the next one. */
function haveLanes(page: KernelPage, count: number): Promise<boolean> {
  return isSoon(async () => {
    const where = await page.call<string>("whereabouts")
    return (where.match(IN_LANE)?.length ?? 0) >= count
  })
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
/** A run that has not got its folder ends with this, and none of the scripts does. */
const NO_FOLDER = 99
/** What a shell gives for a program that a signal has ended is above this, and this for SIGKILL. */
const [EXITS_END, KILLED] = [128, 137]
/**
 * The storm has two shells that may run one script at the same time, and a killed one leaves its files. So each run has a folder of
 * its own. Otherwise one takes away a name that a program of the other waits for.
 */
const inOwnFolder = ([script, ...right]: Script, folder = "run$$"): Script => [
  `mkdir ${folder} || exit $(($? > ${EXITS_END} ? $? : ${NO_FOLDER})); cd ${folder} || exit ${NO_FOLDER}; ${script}`,
  ...right,
]
const planOf = (mark: number, work: readonly Script[]) => ({
  seconds: STORM_SECONDS,
  mark,
  restMs: STORM_REST_MS,
  side: 2,
  inside: 0,
  work,
  notBegun: NO_FOLDER,
})
/** The storm would call each run ended otherwise, and be right without a single one of its scripts. */
async function neverBegins(page: KernelPage): Promise<string | undefined> {
  const script = inOwnFolder(["echo it began", "it began\n"], "taken")
  const ended = await page.sh(`mkdir() { sh -c 'kill -9 $$'; }; ${script[0]}`)
  if (ended.status !== KILLED || ended.out !== "")
    return `with \`mkdir\` killed it ends so: ${JSON.stringify(ended)}`
  const made = await page.sh("mkdir taken")
  if (made.status !== 0) return `the folder was not made: ${JSON.stringify(made)}`
  const { failures, right } = await page.call<Storm>("storm", planOf(1, [script]))
  const isExpected = (text: string): boolean => text.startsWith(`did not begin ${script[0]}:`)
  const isNoticed = right === 0 && failures.length > 0 && failures.every(isExpected)
  return isNoticed ? undefined : `${right} were right, and ${JSON.stringify(failures)}`
}
async function storm(
  run: TestRun,
  page: KernelPage,
  mark: number,
  work: readonly Script[],
): Promise<string | undefined> {
  const plan = planOf(
    mark,
    work.map((script) => inOwnFolder(script)),
  )
  const result = await page.call<Storm>("storm", plan)
  run.log(JSON.stringify(result))
  if (result.failures.length > 0) return result.failures.join("\n")
  if (result.hit === 0) return `no program was ended: ${JSON.stringify(result)}`
  return wrongAfter(page, work[0]!)
}
