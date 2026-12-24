/** Programs that fault, overflow, grow and never stop, and what others notice of it. */
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const FOUR = { workers: 4, warm: 4 }
const TWO_WORKERS = "two Workers"
const WAYS: Readonly<Record<string, BootOptions>> = {
  one: { host: { spread: "none" } },
  usual: {},
  busy: { ...FOUR, host: { spread: "busy" } },
  /** As `busy`, but a busy program goes on to the end of its slice. */
  "busy-whole": { ...FOUR, host: { spread: "busy", wakeSliceMs: 4 } },
  /** What a program does to those of the other Worker. Its turns are so long that only its calls take the lock. */
  [TWO_WORKERS]: {
    workers: 2,
    warm: 2,
    host: { spread: "none", sliceMs: MINUTE_MS, sharedSliceMs: MINUTE_MS, wakeSliceMs: MINUTE_MS },
  },
}
const LIMIT_MS = 45_000
const INTERRUPT = 2
const INTERRUPTED = 130
/** What runs beside a shell that starts one short command after the other. */
const NEIGHBOURS = ["none", "spin", "calls", "stats", "reads"]
const RUNS = 30
const MIB = [64, 1024]

interface Abused {
  readonly faults: readonly { right: boolean; script: string; out: string; err: string }[]
  readonly interrupts: Readonly<
    Record<string, { exit: { code: number; signal: number }; out: string; ms: number }>
  >
}
interface Neighbour {
  readonly runsMs: readonly number[]
}
async function faults(page: KernelPage): Promise<string> {
  const { faults: all, interrupts } = await page.call<Abused>("abuse")
  const wrong = all.filter(({ right }) => !right).map((fault) => JSON.stringify(fault))
  const alive = Object.entries(interrupts)
    .filter(([, { exit }]) => exit.signal !== INTERRUPT && exit.code !== INTERRUPTED)
    .map(([name, ended]) => `Ctrl-C and ${name}: ${JSON.stringify(ended)}`)
  return wrong.concat(alive).join("\n")
}
async function beside(page: KernelPage, guest: string): Promise<string | undefined> {
  const { runsMs } = await page.call<Neighbour>("neighbour", guest, RUNS)
  return runsMs.length === RUNS ? undefined : `only ${runsMs.length} of ${RUNS} commands ran`
}
const OTHER_WORKER = 1
const BROKEN = 1
const LONG_AFTER_MS = 500
const MOST_WAIT_MS = 15_000
/** The call of a program breaks down with the lock. The program can't go on, and a shell in the first Worker gets the lock. */
async function besideBroken(page: KernelPage): Promise<string | undefined> {
  const ended = page.call<{ code: number }>("on", OTHER_WORKER, "brokenCall")
  await Promise.race([ended, Bun.sleep(LONG_AFTER_MS)])
  const shell = page.sh(": >beside && echo went on")
  const answer = await Promise.race([shell, Bun.sleep(MOST_WAIT_MS)])
  if (!answer) return "the shell still waits for the lock"
  if (answer.out !== "went on\n") return `the shell printed ${JSON.stringify(answer.out)}`
  const { code } = await ended
  return code === BROKEN ? undefined : `the program ended with ${code}`
}
async function afterwards(page: KernelPage): Promise<string> {
  const { out } = await page.sh("clear >/dev/null; echo alive")
  const { processes } = await page.call<{ processes: number }>("counts")
  const wrong = await page.call<readonly string[]>("pageAudit")
  return wrong
    .concat(
      out === "alive\n" ? [] : `the shell printed ${JSON.stringify(out)}`,
      processes === 0 ? [] : `${processes} processes are left`,
    )
    .join("\n")
}
async function abuse(run: TestRun): Promise<void> {
  const { part } = run.plan
  const usual: Readonly<Record<string, (page: KernelPage) => Promise<unknown>>> = {
    "faults and Ctrl-C": faults,
    ...Object.fromEntries(
      NEIGHBOURS.map((guest) => [`a shell beside ${guest}`, (page) => beside(page, guest)]),
    ),
    ...Object.fromEntries(
      MIB.map((mib) => [`a program that grows to ${mib} MiB`, (page) => page.call("grow", mib)]),
    ),
  }
  const tests = {
    ...(part === TWO_WORKERS
      ? { "a shell beside a program whose call breaks down": besideBroken }
      : usual),
    "the kernel afterwards": afterwards,
  }
  const chosen = run.choose(
    Object.entries(tests).map(([name, work]) => ({ name: `${part}: ${name}`, work })),
  )
  if (chosen.length === 0) return
  const page = await KernelPage.open(run)
  await page.boot(WAYS[part])
  for (const { name, work } of chosen) {
    const answer = async (): Promise<string | undefined> => {
      const wrong = await work(page)
      return typeof wrong === "string" ? wrong : undefined
    }
    await page.test(name, answer, LIMIT_MS)
  }
}
const suite: Suite = {
  about: "Programs that fault, overflow, grow and never stop, and their neighbours",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: abuse,
}
export default suite
