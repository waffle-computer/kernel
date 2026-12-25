/** Programs that fault, overflow, grow and never stop, and what others notice of it. */
import { HEADER_BYTES, I32, Section, sections, u32 } from "../../../kernel/worker/wasm-code.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { build, call, constant, memoryAt, padded } from "../worker/module.ts"
import { print } from "./script-cases.ts"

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
/** Ends at once. */
const ends = (pages: number, data: readonly { at: number; bytes: Uint8Array }[] = []) =>
  build({
    imports: [{ module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }],
    functions: [{ code: constant(0).concat(call(0)), export: "_start" }],
    pages,
    data,
  })
/** Too much for an instance to be kept: 100 MiB. */
const LARGE = ends(1600)
/** The image has no `chmod`, but a copy may run like what it was copied from. */
const NEW = "cp /usr/bin/clear x"
const TEN = Array(10).fill("p").join(" ")
/** 100,000 pieces of data, as many as engines allow. All are the same, so the shell can make ten times as many of them at once. */
function pieces(): string {
  const [all, one] = [100_000, 100].map((count) =>
    ends(1, Array(count).fill({ at: 8, bytes: new Uint8Array([1]) })),
  ) as [Uint8Array, Uint8Array]
  const { from } = sections(all).find(({ id }) => id === Section.DATA)!
  const start = from + u32(100_000).length
  const hundred = one.subarray(sections(one).find(({ id }) => id === Section.DATA)!.from + 1)
  return `${NEW}; ${print(hundred)} >p; for i in 1 2 3; do cat ${TEN} >q; mv q p; done; (${print(all.subarray(0, start))}; cat p) >x; rm p`
}
/** Each script and what it prints. No compiler makes such files. What the page counts for them must be what they need. */
const OUTSIDE: readonly (readonly [script: string, out: string])[] = [
  [`${NEW}; ${print(padded(LARGE, memoryAt(LARGE))!)} >x; ./x; ./x; echo $?`, "0\n"],
  [
    `${NEW}; ${print(LARGE.subarray(0, HEADER_BYTES))} >x; dd if=/dev/null of=x bs=1M seek=2048 count=0 2>/dev/null; ./x 2>&1; echo $?`,
    "/usr/bin/dash: 1: ./x: Out of memory\n126\n",
  ],
  [`${pieces()}; ./x; echo $?`, "0\n"],
]
async function outside(page: KernelPage): Promise<string> {
  const wrong: string[] = []
  for (const [script, out] of OUTSIDE) {
    const ran = await page.sh(`${script}; rm x`)
    if (ran.out !== out)
      wrong.push(`${script.slice(-60)} should print ${JSON.stringify(out)}: ${JSON.stringify(ran)}`)
  }
  // The Workers keep a few small instances. Whoever gives back more than it had takes the sum below zero.
  const held = await page.call<number>("memoryHeld")
  if (held < 0) wrong.push(`programs have ${held} pages`)
  return wrong.concat(await page.call<readonly string[]>("pageAudit")).join("\n")
}
/**
 * More programs that compute than one turn of their Worker has room for. The first that is through says who has come to a quarter
 * of the way by then.
 */
const CROWD = [1, 2, 3, 4, 5, 6, 7, 8]
const COUNT = `for n in ${CROWD.join(" ")}; do (
i=0; while [ $i -lt 40000 ]; do i=$((i+1)); [ $i -ne 10000 ] || : >on$n; done
(set -C; : >first) 2>/dev/null && echo on*) & done; wait; rm on* first`
async function crowd(page: KernelPage): Promise<string | undefined> {
  const { out, err } = await page.sh(COUNT)
  const all = CROWD.map((n) => `on${n}`).join(" ")
  return out === `${all}\n` ? undefined : `only these got on: ${JSON.stringify(out)} ${err}`
}
/** Short commands beside many programs that never stop. Those write a line whenever they have come a bit further. */
const MANY = 16
const [LOOPS, COMMANDS_EACH] = [4, 100]
const MOST_LINES = 300
const SHORT = `for n in $(seq ${MANY}); do (
i=0; while :; do i=$((i+1)); [ $((i%1000)) -ne 0 ] || echo >>on; done) & crowd="$crowd $!"; done
/usr/bin/echo >o; i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; from=$(wc -l <on)
for n in $(seq ${LOOPS}); do (
i=0; while [ $i -lt ${COMMANDS_EACH} ]; do /usr/bin/echo >o; i=$((i+1)); done) & loops="$loops $!"; done
wait $loops; to=$(wc -l <on); kill -9 $crowd; wait; rm on o; echo $((to-from))`
async function shortBesideMany(page: KernelPage, run: TestRun): Promise<string | undefined> {
  const { out, err } = await page.sh(SHORT)
  run.note(`the others came ${out.trim()} lines further meanwhile`)
  const isRight = /^\d+\n$/.test(out) && Number(out) < MOST_LINES
  return isRight ? undefined : `the others came ${JSON.stringify(out)} lines further ${err}`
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
    "programs that no compiler made": outside,
    // With more Workers it would also be up to the computer.
    ...(part === "one" && {
      "many programs that compute": crowd,
      "short commands beside many programs that compute": (page) => shortBesideMany(page, run),
    }),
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
