/**
 * What the part beside a program makes of the times that the kernel tells while a call waits. The kernel here is a list of
 * answers, and the clock stands still but for the waits. `LAB_CORE_MODULES=DIRECTORY bun packages/waffle/tests/kernel/core/times.ts`.
 */
import { JS_TAG, newBroken } from "../../../kernel/abi/gate.ts"
import { THROWN } from "../../../kernel/abi/module-shape.ts"
import { Clock, EAGAIN, TIMER_ABSTIME } from "../../../kernel/abi/wire.ts"
import { WaitResult } from "../../../kernel/tables/process.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { casesFor } from "./chosen-cases.ts"
import { bridgesAlone, withTheRest } from "./files.ts"

const ORIGIN = 1_700_000_000_000
/** Of the program's memory. */
const PAGES = 4
const FD = 3
const [LIST, OUT, BUFFER, BYTES] = [0, 256, 4096, 8] as const
const SIGNAL_TIME = BUFFER + 64
const SEEN = 77
const TRY_AGAIN = 6
const BUDGET = 1000

/** One try: when it is made, what the kernel answers, and what the program then waits for. */
interface Try {
  readonly at: number
  readonly answer: number
  /** What the kernel leaves with `LOOK_AT` or with a limit. */
  readonly time?: number
  /** Until when it waits on its own clock, and whether every handler ends that. */
  readonly until?: number
  readonly isOnce?: boolean
  readonly isLate?: boolean
}
const { NOT_YET, LOOK_AT, LIMITED, LIMITED_ONCE } = Answer
const refused = -TRY_AGAIN
// Like a sleep, a socket timeout allows for rounding at both ends on the shared clock.
const LIMIT = 1050 + 1 / 2048
const cases: Readonly<Record<string, readonly Try[]>> = {
  "no time at all": [
    { at: 1000, answer: NOT_YET, until: Infinity },
    { at: 900_000, answer: BYTES },
  ],
  "a limit begins with the first wait, and only once": [
    { at: 1000, answer: LIMITED, time: 50, until: LIMIT },
    { at: 1020, answer: LIMITED, time: 50, until: LIMIT },
    { at: 1030, answer: LIMITED, time: 5, until: LIMIT },
    { at: 1040, answer: LIMITED, time: 9000, until: LIMIT },
    { at: 1050, answer: LIMITED, time: 50, until: LIMIT },
    { at: LIMIT, answer: refused, isLate: true },
  ],
  "a limit whose call every handler ends": [
    { at: 1000, answer: LIMITED_ONCE, time: 50, until: LIMIT, isOnce: true },
    { at: 1049, answer: LIMITED_ONCE, time: 50, until: LIMIT, isOnce: true },
    { at: 1051, answer: refused, isLate: true },
  ],
  "a look is not the end of a call": [
    { at: 1000, answer: LOOK_AT, time: ORIGIN + 1100, until: 1100 },
    { at: 1100, answer: LOOK_AT, time: ORIGIN + 1100, until: 1100 },
    { at: 1200, answer: BYTES },
  ],
  "each wait has a look of its own": [
    { at: 1000, answer: LOOK_AT, time: ORIGIN + 9000, until: 9000 },
    { at: 1010, answer: LOOK_AT, time: ORIGIN + 1100, until: 1100 },
    { at: 1020, answer: LOOK_AT, time: ORIGIN + 5000, until: 5000 },
    { at: 1030, answer: NOT_YET, until: Infinity },
    { at: 1040, answer: BYTES },
  ],
  "a look before the end of a limit, and one after it": [
    { at: 1000, answer: LIMITED, time: 50, until: LIMIT },
    { at: 1010, answer: LOOK_AT, time: ORIGIN + 1020, until: 1020 },
    { at: 1020, answer: LOOK_AT, time: ORIGIN + 8000, until: LIMIT },
    { at: LIMIT, answer: refused, isLate: true },
  ],
}

const { bridge: module } = await bridgesAlone()
type Imports = Record<string, Record<string, WebAssembly.ImportValue>>

function bridge(
  memory: WebAssembly.Memory,
  { kernel, host }: Record<"kernel" | "host", Imports[string]>,
): WebAssembly.Exports {
  const offered: Imports = {
    program: { memory, pages: () => PAGES },
    kernel,
    host: { of_shared: (moment: number) => moment - ORIGIN, ...host },
    turns: {
      budget: new WebAssembly.Global({ value: "i32", mutable: true }, BUDGET),
      broken: newBroken(),
      [THROWN[1]]: JS_TAG,
    },
  } as unknown as Imports
  return new WebAssembly.Instance(module, withTheRest(module, offered)).exports
}

/** After 100 ns the local clock has advanced, but adding the origin still rounds it back to the start. */
function shortSleep(flags: number, ns: number): void {
  const memory = new WebAssembly.Memory({ initial: PAGES })
  const view = new DataView(memory.buffer)
  view.setBigInt64(BUFFER, flags === TIMER_ABSTIME ? BigInt(ORIGIN / 1000) : 0n, true)
  view.setUint32(BUFFER + 8, ns, true)
  let at = 0
  const pause = (_caller: number, how: number): bigint =>
    (how & Step.LATE) !== 0 ? BigInt(Answer.DONE) << 32n : (BigInt(NOT_YET) << 32n) | BigInt(SEEN)
  const wait = (_seen: number, until: number): number => {
    if (ns === 0 || until <= at || !Number.isFinite(until))
      throw new Error(`bad wait until ${until}`)
    at = until
    return 0
  }
  const exports = bridge(memory, {
    kernel: { pause },
    host: { now: () => at, told: () => at, wait_once: wait },
  })
  const sleep = exports["runtime_proc.clock_nanosleep"]
  if (typeof sleep !== "function" || sleep(Clock.MONOTONIC, flags, BUFFER, 0) !== 0)
    throw new Error("sleep failed")
  const elapsed = (ORIGIN + at - ORIGIN) * 1e6
  if (elapsed < ns) throw new Error(`slept ${elapsed} ns instead of ${ns}, flags ${flags}`)
  console.log(`ok: sleep for ${ns} ns, flags ${flags}`)
}

shortSleep(0, 0)
shortSleep(0, 100)
shortSleep(TIMER_ABSTIME, 100)

/** The first look by poll and epoll is always late. Only the next one can ask to wait. */
function shortWait(
  name: string,
  args: readonly (number | bigint)[],
  expected: number,
  ns: number,
): void {
  const memory = new WebAssembly.Memory({ initial: PAGES })
  const view = new DataView(memory.buffer)
  view.setUint32(SIGNAL_TIME + 8, ns, true)
  view.setBigUint64(LIST + 24, BigInt(ns), true)
  let at = 0
  let question = 0n
  const pending = (BigInt(NOT_YET) << 32n) | BigInt(SEEN)
  const late = (how: number): boolean => (how & Step.LATE) !== 0
  const wait = (_seen: number, until: number): number => {
    if (ns === 0 || until <= at || !Number.isFinite(until))
      throw new Error(`${name} waited until ${until}`)
    at = until
    return 0
  }
  const exports = bridge(memory, {
    kernel: {
      put_long: (_caller: number, _at: number, value: bigint) => void (question = value),
      take_long: () => question,
      poll: (_caller: number, _count: number, how: number) => (late(how) ? 0n : pending),
      epoll_wait: (_caller: number, _fd: number, _most: number, how: number) =>
        late(how) ? 0n : pending,
      waited: (_caller: number, how: number) => (late(how) ? BigInt(WaitResult.Late) : pending),
      take_signal: (_caller: number, _set: number, how: number) =>
        late(how) ? [-EAGAIN, 0, 0, 0] : [NOT_YET, SEEN, 0, 0],
    },
    host: { now: () => at, told: () => at, wait_once: wait },
  })
  const call = exports[name]
  if (typeof call !== "function" || call(...args) !== expected) throw new Error(`${name} failed`)
  const elapsed = (ORIGIN + at - ORIGIN) * 1e6
  if (elapsed < ns) throw new Error(`${name} waited ${elapsed} ns instead of ${ns}`)
  console.log(`ok: ${name} for ${ns} ns`)
}

/** Makes one `read` with these answers. What is wrong. */
function played(tries: readonly Try[]): readonly string[] {
  const wrong: string[] = []
  const equal = (what: string, got: unknown, want: unknown): void => {
    if (got !== want) wrong.push(`${what}: ${String(got)} instead of ${String(want)}`)
  }
  const memory = new WebAssembly.Memory({ initial: PAGES })
  const view = new DataView(memory.buffer)
  view.setUint32(LIST, BUFFER, true)
  view.setUint32(LIST + 4, BYTES, true)
  let made = -1
  const now = (): Try => tries[Math.max(0, made)]!
  const read = (_caller: number, _fd: number, _bytes: number, how: number): bigint => {
    equal(`try ${made}, whether it is late`, (how & Step.LATE) !== 0, now().isLate ?? false)
    equal(`try ${made}, whether it is another one`, (how & Step.AGAIN) !== 0, made > 0)
    const { answer } = now()
    const [first, second] = answer > 0 ? [Answer.DONE, answer] : [answer, waits(answer) ? SEEN : 0]
    return (BigInt(first) << 32n) | BigInt(second)
  }
  const waits = (answer: number): boolean => answer <= NOT_YET
  const wait =
    (isOnce: boolean) =>
    (seen: number, until: number): number => {
      const wanted = now()
      equal(`try ${made}, the wake word`, seen, SEEN)
      equal(`try ${made}, until when it waits`, until, wanted.until)
      equal(`try ${made}, whether a handler ends it`, isOnce, wanted.isOnce ?? false)
      made++
      return 0
    }
  const exports = bridge(memory, {
    kernel: { read, take_long: () => 0n, look_at: () => now().time, limit: () => now().time },
    host: { wait: wait(false), wait_once: wait(true), now: () => now().at, told: () => now().at },
  })
  const call = exports["wasi_snapshot_preview1.fd_read"] as (...args: number[]) => number
  made = 0
  const errno = call(FD, LIST, 1, OUT)
  const last = tries.at(-1)!
  equal("tries", made, tries.length - 1)
  equal("what the program gets", errno, last.answer < 0 ? -last.answer : 0)
  return wrong
}

let failed = 0
for (const ns of [0, 100]) {
  const duration = BigInt(ns)
  const waits = [
    ["wasi_snapshot_preview1.poll_oneoff", [LIST, BUFFER, 1, OUT], 0],
    ["runtime_proc.epoll_pwait", [FD, BUFFER, 1, duration, 0, OUT], 0],
    ["runtime_proc.__waffle_wait32", [BUFFER, 0, duration, 0], WaitResult.Late],
    ["runtime_proc.__waffle_wait64", [BUFFER, 0n, duration, 0], WaitResult.Late],
    ["runtime_proc.sigtimedwait", [BUFFER, OUT, 0, SIGNAL_TIME], -EAGAIN],
  ] as const
  for (const [name, args, expected] of waits) {
    try {
      shortWait(name, args, expected, ns)
    } catch (error) {
      failed++
      console.log(`WRONG: ${name} for ${ns} ns: ${String(error)}`)
    }
  }
}
for (const [name, tries] of casesFor(cases, process.argv.slice(2)).runs) {
  const wrong = played(tries)
  if (wrong.length > 0) failed++
  console.log(wrong.length === 0 ? `ok: ${name}` : `WRONG: ${name}\n   ${wrong.join("\n   ")}`)
}
process.exit(failed === 0 ? 0 : 1)
