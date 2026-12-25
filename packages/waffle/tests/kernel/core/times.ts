/**
 * What the part beside a program makes of the times that the kernel tells while a call waits. The kernel here is a list of
 * answers, and the clock stands still but for the waits. `LAB_CORE_MODULES=DIRECTORY bun packages/waffle/tests/kernel/core/times.ts`.
 */
import { JS_TAG, newBroken } from "../../../kernel/abi/gate.ts"
import { THROWN } from "../../../kernel/core/core.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { bridgesAlone } from "./files.ts"

const ORIGIN = 1_700_000_000_000
/** Of the program's memory. */
const PAGES = 4
const FD = 3
const [LIST, OUT, BUFFER, BYTES] = [0, 256, 4096, 8] as const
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
const cases: Readonly<Record<string, readonly Try[]>> = {
  "no time at all": [
    { at: 1000, answer: NOT_YET, until: Infinity },
    { at: 900_000, answer: BYTES },
  ],
  "a limit begins with the first wait, and only once": [
    { at: 1000, answer: LIMITED, time: 50, until: 1050 },
    { at: 1020, answer: LIMITED, time: 50, until: 1050 },
    { at: 1030, answer: LIMITED, time: 5, until: 1050 },
    { at: 1040, answer: LIMITED, time: 9000, until: 1050 },
    { at: 1050, answer: refused, isLate: true },
  ],
  "a limit whose call every handler ends": [
    { at: 1000, answer: LIMITED_ONCE, time: 50, until: 1050, isOnce: true },
    { at: 1049, answer: LIMITED_ONCE, time: 50, until: 1050, isOnce: true },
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
    { at: 1000, answer: LIMITED, time: 50, until: 1050 },
    { at: 1010, answer: LOOK_AT, time: ORIGIN + 1020, until: 1020 },
    { at: 1020, answer: LOOK_AT, time: ORIGIN + 8000, until: 1050 },
    { at: 1050, answer: refused, isLate: true },
  ],
}

const { bridge: module } = await bridgesAlone()
type Imports = Record<string, Record<string, WebAssembly.ImportValue>>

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
  const offered: Imports = {
    program: { memory, pages: () => PAGES },
    kernel: { read, take_long: () => 0n, look_at: () => now().time, limit: () => now().time },
    host: {
      wait: wait(false),
      wait_once: wait(true),
      now: () => now().at,
      of_shared: (moment: number) => moment - ORIGIN,
    },
    turns: {
      budget: new WebAssembly.Global({ value: "i32", mutable: true }, BUDGET),
      broken: newBroken(),
      [THROWN[1]]: JS_TAG,
    },
  } as unknown as Imports
  const { exports } = new WebAssembly.Instance(module, withTheRest(offered))
  const call = exports["wasi_snapshot_preview1.fd_read"] as (...args: number[]) => number
  made = 0
  const errno = call(FD, LIST, 1, OUT)
  const last = tries.at(-1)!
  equal("tries", made, tries.length - 1)
  equal("what the program gets", errno, last.answer < 0 ? -last.answer : 0)
  return wrong
}
/** Everything else that the module wants does nothing. */
function withTheRest(offered: Imports): Imports {
  const all: Imports = {}
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    const found = offered[from]?.[name]
    if (!found && kind !== "function") throw new Error(`${from}.${name} is a ${kind}`)
    all[from] = { ...all[from], [name]: found ?? ((() => 0) as unknown as WebAssembly.ImportValue) }
  }
  return all
}

let failed = 0
for (const [name, tries] of Object.entries(cases)) {
  const wrong = played(tries)
  if (wrong.length > 0) failed++
  console.log(wrong.length === 0 ? `ok: ${name}` : `WRONG: ${name}\n   ${wrong.join("\n   ")}`)
}
process.exit(failed === 0 ? 0 : 1)
