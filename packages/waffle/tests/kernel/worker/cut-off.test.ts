/**
 * A call of a program that is cut off in the middle of a change. The program ends by it, also one that catches all that can be
 * caught, and nothing of the call is left: others get the lock at once, and the next call finds nothing that this one has noted.
 */
import { expect, test as anyTest } from "bun:test"
import { DASH, ENV, run, sh, type Terminal } from "../../../kernel/worker/driver.ts"
import { whenStepped } from "../../../kernel/worker/stepped.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootReleased } from "../check.ts"
import {
  afterSteps,
  auditFiles,
  Files,
  Mishap,
  newStat,
  P,
  PAGE,
  ProcState,
  ROOT_INO,
  STEP_PAGES,
  Waiter,
} from "../core.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { testReleased } from "../program-tests.ts"
import { broken } from "../world.ts"
import {
  catching,
  EMPTIES,
  FRESH,
  MAKES,
  QUIET,
  quiet,
  type Round,
  ROUNDS,
  ROUNDS_IN_RUST,
  STARTS,
} from "./catching.ts"

const core = coreNamed(process.env.LAB_CORE)
/** Not from `testReleased`: without the released programs that is this one already, which has no `skip` of its own. */
const { skip } = anyTest
/** The build that a page gets has no place where it could be cut off. */
const test = core === Core.RUST ? skip : testReleased
const testInRust = core === Core.CHECKED ? testReleased : skip
/** For what breaks down in a function of the TypeScript core, which a program on another core doesn't come to. */
const testInTypeScript = core === Core.TYPESCRIPT ? testReleased : skip

test("a program that traps with the lock has given it back before anything else happens", async () => {
  /** Who had the lock when the Worker said that a program had failed. */
  const holders: number[] = []
  const host = await bootReleased({
    stepped: true,
    diagnostic: () => void holders.push(host.kernel.mutex.holder),
  })
  const { kernel } = host
  let traps = 0
  const trap = afterSteps(0, Mishap.TRAP, kernel.words, kernel.worker, () => {
    whenStepped(undefined)
    traps++
  })
  whenStepped(() => {
    if (kernel.mutex.held()) trap()
  })
  await sh(host, "cat /dev/null")
  expect(traps).toBe(1)
  expect(holders).toEqual([0])
  expect((await sh(host, "echo went on")).out).toBe("went on\n")
  expect(kernel.audit()).toEqual([])
})

const PROGRAM = "/work/catching"
/** What a program ends with that has broken down, as one that traps does. */
const BROKEN = { code: 1, signal: 0 }
/** The first steps of a round one after the other, and then fewer and fewer of those that a long one has behind them. */
const STEPS = Array.from({ length: 24 }, (_, step) => step).concat(
  Array.from({ length: 23 }, (_, i) => 24 + Math.floor(1.6 ** i)),
)
async function put(host: SuspendHost, round: Round): Promise<void> {
  await host.files.put(PROGRAM, catching(round, false), 0o755)
  await host.files.put(QUIET, quiet(), 0o755)
}
const ENTER = new Uint8Array([13])
/** Runs the program, and calls `onReady` while it waits before its first round. `opened` is what the shell opens for it. */
function runIt(host: SuspendHost, onReady: () => void, opened = ""): ReturnType<typeof run> {
  let waiting: Terminal | undefined
  return run(host, {
    argv: [DASH, "-c", `exec ${PROGRAM} ${opened}`],
    env: ENV,
    cwd: "/work",
    terminal: { rows: 24, columns: 80, onReady: (terminal) => void (waiting = terminal) },
    stdout: () => {
      const terminal = waiting
      // The terminal shows what is typed too.
      if (!terminal) return
      waiting = undefined
      onReady()
      terminal.type(ENTER)
    },
    stderr: () => {},
  })
}

const STEP_BYTES = STEP_PAGES * PAGE
/** Puts the file there that a program empties in two steps. */
const fill = ({ files }: SuspendHost): Promise<unknown> =>
  files.put(`/${FRESH}`, new Uint8Array(2 * STEP_BYTES), 0o666)
function sizeOf({ files }: SuspendHost): number {
  const stat = newStat()
  files.actFor(0, 0)
  expect(files.stat(ROOT_INO, `/${FRESH}`, true, stat)).toBe(0)
  return stat.size
}
const processes = ({ kernel }: SuspendHost): number =>
  Array.from({ length: kernel.procHigh }, (_, slot) => kernel.proc(slot, P.State)).filter(
    (state) => state !== ProcState.Free,
  ).length
/** Those that a program had started before still run when it ends. */
async function untilLeft(host: SuspendHost, count: number): Promise<void> {
  while (processes(host) > count) await Bun.sleep(1)
}

interface Around {
  before?(host: SuspendHost): Promise<unknown>
  after?(host: SuspendHost): void
}
/** Cuts a program off at each of the steps, and does something before and after each run. */
async function cutOff(round: Round, { before, after }: Around = {}): Promise<void> {
  /** Who had the lock when a program had just failed. Later the end of its process gives it back in any case. */
  const holders = new Set<number>()
  const host = await bootReleased({
    stepped: true,
    diagnostic: () => void holders.add(host.kernel.mutex.holder),
  })
  const { files, kernel } = host
  await put(host, round)
  const count = processes(host)
  let held = 0
  let again: ReturnType<typeof setImmediate> | undefined
  const cutAt = (step: number): void =>
    whenStepped(
      afterSteps(step, Mishap.ERROR, kernel.words, kernel.worker, () => {
        whenStepped(undefined)
        held += Number(kernel.mutex.held())
        // A child begins within the call of its parent. When that is what was cut off, only the child is over.
        again = setImmediate(cutAt, step)
      }),
    )
  for (const step of STEPS) {
    await before?.(host)
    const ended = await runIt(host, () => cutAt(step))
    clearImmediate(again)
    whenStepped(undefined)
    expect([step, ended, kernel.mutex.holder]).toEqual([step, BROKEN, 0])
    await untilLeft(host, count)
    expect([step, processes(host)]).toEqual([step, count])
    after?.(host)
  }
  expect(held).toBeGreaterThan(0)
  expect(Array.from(holders)).toEqual([0])
  expect((await sh(host, "echo went on")).out).toBe("went on\n")
  expect(auditFiles(kernel, files).concat(kernel.audit())).toEqual([])
}
const nameOf = (name: string): string =>
  `a program that ${name} ends by an error in a call, and nothing of the call is left`
for (const [name, round] of Object.entries(ROUNDS)) test(nameOf(name), () => cutOff(round))
for (const [name, round] of Object.entries(ROUNDS_IN_RUST))
  testInRust(nameOf(name), () => cutOff(round))
testInRust(
  "a program that empties a file ends by an error in a call, after a whole step",
  async () => {
    const sizes = new Set<number>()
    await cutOff(EMPTIES, { before: fill, after: (host) => void sizes.add(sizeOf(host)) })
    expect(Array.from(sizes).toSorted((a, b) => a - b)).toEqual([0, STEP_BYTES, 2 * STEP_BYTES])
  },
)

const fault = (): never => {
  throw new TypeError("a fault")
}
testInTypeScript(
  "what a call that broke down has noted does not count for the next one",
  async () => {
    const host = await bootReleased()
    const { calls, files, kernel } = host
    await put(host, MAKES)
    const SOMEBODY = 7
    const { mkdir } = calls
    calls.mkdir = () => {
      calls.mkdir = mkdir
      files.begin()
      files.waiter = calls.halfOpen = SOMEBODY
      return fault()
    }
    expect(await runIt(host, () => {})).toEqual(BROKEN)
    expect([kernel.mutex.holder, files.waiter, calls.halfOpen]).toEqual([0, Waiter.NOBODY, 0])
    expect(kernel.audit()).toEqual([])
  },
)

testInTypeScript("a call that breaks down between two steps no longer keeps the file", async () => {
  const host = await bootReleased()
  const { files, kernel } = host
  await put(host, EMPTIES)
  await fill(host)
  const kept = (): number => files.orphansOf(kernel.worker).length
  const before = kept()
  let during = 0
  const { emptyRest } = files
  files.emptyRest = () => {
    files.emptyRest = emptyRest
    files.pauseStep()
    during = kept()
    files.begin()
    return fault()
  }
  expect(await runIt(host, () => {})).toEqual(BROKEN)
  expect([kernel.mutex.holder, during, kept()]).toEqual([0, before + 1, before])
  expect(kernel.audit()).toEqual([])
})

/** Files whose change breaks down before one of the words that it writes. */
class Breaking extends Files {
  /** So many words are written before that. */
  left = Infinity
  protected override set(address: number, value: number): void {
    if (this.left-- === 0) return fault()
    super.set(address, value)
  }
}
/** So many words a program writes that makes a directory, removes it, and begins again. */
const WORDS = 30
testInTypeScript(
  "a call that is cut off before any word of its change leaves no mark",
  async () => {
    const host = await bootReleased({ Files: Breaking })
    await put(host, MAKES)
    const files = host.files as Breaking
    for (let step = 0; step < WORDS; step++) {
      const cutAt = (): void => void (files.left = step)
      // Its end closes this file, and that is the next change of files here.
      const ended = await runIt(host, cutAt, `5<${PROGRAM}`)
      expect([step, ended, broken(host)]).toEqual([step, BROKEN, []])
    }
    expect((await sh(host, "echo went on")).out).toBe("went on\n")
  },
)

testInTypeScript(
  "a child is gone when its parent's call breaks down while it goes to its directory",
  async () => {
    const host = await bootReleased()
    const { calls, files, kernel } = host
    await put(host, STARTS)
    const before = processes(host)
    let during = 0
    const { chdir } = calls
    calls.chdir = () => {
      calls.chdir = chdir
      during = processes(host)
      files.begin()
      return fault()
    }
    expect(await runIt(host, () => {})).toEqual(BROKEN)
    // The one that has started the program, the program and its child.
    expect([during - before, processes(host) - before]).toEqual([3, 0])
    expect([kernel.mutex.holder, calls.caller]).toEqual([0, undefined])
    expect(kernel.audit()).toEqual([])
  },
)
