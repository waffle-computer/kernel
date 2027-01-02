/**
 * A program whose call breaks down in the middle of a change, and the shell in the other Worker that waits for its lock. Only the build
 * with a step before each store can be stopped there, so this needs `LAB_CORE_MODULES`, and CI runs it where it makes that build.
 */
import type { BrokenCall, Fault } from "../../../../../lab/combined/broken-call.ts"
import { type BootOptions, type Ended, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { afterwards } from "./afterwards.ts"

/** What a program does to those of the other Worker. Its turns are so long that only its calls take the lock. */
const TWO_WORKERS: BootOptions = {
  workers: 2,
  warm: 2,
  host: { spread: "none", sliceMs: MINUTE_MS, sharedSliceMs: MINUTE_MS, wakeSliceMs: MINUTE_MS },
}
const LIMIT_MS = 45_000
const MOST_WAIT_MS = 15_000
const LOOK_MS = 20
/** What the program ends with, and the one call that breaks down. In Rust that is in the middle of its change. */
function brokenOnce(): BrokenCall {
  const fault: Fault = {
    call: "path_remove_directory",
    isReady: true,
    isLocked: true,
    hasChanged: true,
    isAwaited: true,
  }
  return { code: 1, signal: 0, faults: [fault], releases: [true] }
}
/**
 * Takes the lock again and again, and goes on when the page has heard how the other program has ended. It starts no program and never
 * waits, so its Worker always has something to do, and takes nobody else.
 */
const UNTIL_BROKEN = `echo begun >begun; until [ -e broken ]; do : >tried; done
echo went on >beside; read -r line <beside; echo $line`
const BEGUN = "until [ -s begun ]; do clear; done >/dev/null; cat begun"
/** The change that broke down is taken back, so the directory that it had begun to remove is there. */
const AFTER_BROKEN = ": >broken; [ ! -d caught ] || echo caught"
/** The case has so long. It ends before its limit, so that the fresh page after it is there for the next one. */
const BESIDE_MS = 30_000
/** In which Worker the only program is. Those who start one have no parent. */
async function workerOfShell(page: KernelPage): Promise<number | undefined> {
  for (const end = performance.now() + MOST_WAIT_MS; performance.now() < end;) {
    const where = await page.call<string>("whereabouts")
    const worker = /Parent \d+,.*? Worker (\d+)/.exec(where)?.[1]
    if (worker !== undefined) return Number(worker)
    await Bun.sleep(LOOK_MS)
  }
  return undefined
}
/**
 * The call of a program breaks down with the lock, while a shell in the other Worker waits for that. The program can't go on, and the
 * shell gets the lock.
 */
async function breaksBeside(page: KernelPage): Promise<string | undefined> {
  const isLate = Bun.sleep(BESIDE_MS).then(() => undefined)
  const inTime = <T>(asked: Promise<T>): Promise<T | undefined> => Promise.race([asked, isLate])
  const shell = page.sh(UNTIL_BROKEN)
  // It ends with the page when the case is wrong before anybody waits for it.
  shell.catch(() => {})
  const worker = await workerOfShell(page)
  if (worker === undefined) return "the shell does not begin"
  // The Worker of the shell hears nothing from the page until that ends.
  const inOther = <T>(...asked: readonly unknown[]): Promise<T | undefined> =>
    inTime(page.call<T>("on", 1 - worker, ...asked))
  const begun = await inOther<Ended>("sh", BEGUN)
  if (begun?.status !== 0 || begun.out !== "begun\n")
    return `the shell does not come to its loop: ${JSON.stringify(begun)}`
  const broken = await inOther<BrokenCall>("brokenCall")
  if (!broken) return "the program whose call breaks down does not end"
  if (!Bun.deepEquals(broken, brokenOnce())) return `it broke down so: ${JSON.stringify(broken)}`
  const next = await inOther<Ended>("sh", AFTER_BROKEN)
  const answer = next && (await inTime(shell))
  if (!answer) return "the shell still waits for the lock"
  const wrong = await page.call<readonly string[]>("pageAudit")
  const isRight = answer.out === "went on\n" && next.out === "caught\n"
  const haveEnded = answer.status === 0 && next.status === 0
  if (isRight && haveEnded && wrong.length === 0) return undefined
  return JSON.stringify({ answer, next, wrong })
}
/** A wrong case leaves programs that never end, so the next one gets a fresh page. */
async function besideBroken(page: KernelPage): Promise<string | undefined> {
  let isRight = false
  try {
    const wrong = await breaksBeside(page)
    isRight = wrong === undefined
    return wrong
  } finally {
    if (!isRight) await page.again()
  }
}

const TESTS: Readonly<Record<string, (page: KernelPage) => Promise<string | undefined>>> = {
  "a shell beside a program whose call breaks down": besideBroken,
  "the kernel afterwards": afterwards,
}
/**
 * A shell that a Worker starts runs in the other one, so after these both have compiled it. While a Worker still compiles one in the
 * background it counts as idle, and the second shell of the case would go there too. With turns this long it would never get one.
 */
async function warmBoth(page: KernelPage): Promise<void> {
  for (const worker of [0, 1]) await page.call("on", worker, "sh", ":")
}
async function brokenCall(run: TestRun): Promise<void> {
  const chosen = run.choose(Object.entries(TESTS).map(([name, work]) => ({ name, work })))
  if (chosen.length === 0) return
  const page = await KernelPage.open(run, { site: Site.Checked })
  await page.boot(TWO_WORKERS)
  await warmBoth(page)
  for (const { name, work } of chosen) await page.test(name, () => work(page), LIMIT_MS)
}
const suite: Suite = {
  about: "A call that breaks down inside the core, and who waits for its lock",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: ["two Workers"],
  limitMs: 2 * MINUTE_MS,
  when: When.Night,
  site: () => Site.Checked,
  run: brokenCall,
}
export default suite
