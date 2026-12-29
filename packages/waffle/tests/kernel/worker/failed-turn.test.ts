/** Something in a Worker's own loop throws. No program is to blame, and all of them go on. */
import { createHost } from "../processes.ts"
import { afterEach, expect, spyOn, test } from "bun:test"
import { newSeat } from "../../../kernel/abi/placement.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { sh } from "./driver.ts"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import type { Image, Snapshot } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootReleased, usualCore } from "../check.ts"
import {
  Condemned,
  Files,
  Head,
  Kernel,
  PAGE_OWNER,
  Task,
  kernelLayout,
  newMemory,
  wordsOf,
  Durable,
  formatFiles,
} from "../core.ts"
import { coreNamed, modulesFor } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"
import { testReleased } from "../program-tests.ts"
import { besideHost } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"

const FAULT = "says the test"
const FAILURES = 5
const HANG_MS = 30_000
/** Forks so often that it uses up many slices, and then takes its next step in a turn. */
const FORKS = "i=0; while [ $i -lt 300 ]; do (:); i=$((i+1)); done; echo $i"

/** Its first turns fail right after one of the programs that wait has taken its step. */
function failing() {
  const seen = { caught: 0 }
  let isInTurn = false
  class Failing extends SuspendHost {
    protected override enter(image: Image): void {
      super.enter(image)
      if (isInTurn && seen.caught < FAILURES) throw new Error(FAULT)
    }
  }
  const take = (turn: () => void): void => {
    isInTurn = true
    try {
      turn()
    } catch {
      seen.caught++
    } finally {
      isInTurn = false
    }
  }
  const askTurn = (turn: () => void): void => void setImmediate(() => take(turn))
  return { seen, boot: () => bootReleased({ Host: Failing, askTurn, sliceMs: 1 }) }
}
testReleased(
  "a turn that fails loses none of those who wait for one",
  async () => {
    const { seen, boot } = failing()
    const host = await boot()
    const { out } = await sh(host, `(${FORKS}) & (${FORKS}) & (${FORKS}) & wait; echo all`)
    expect({ out, caught: seen.caught }).toEqual({ out: "300\n300\n300\nall\n", caught: FAILURES })
    expect(auditKernel(host.kernel)).toEqual([])
  },
  HANG_MS,
)
/** What waits for a timer. Somebody has always called already, so the listener takes one too. */
const looks: (() => void)[] = []
const spies = [
  () =>
    spyOn(Atomics, "waitAsync").mockImplementation(() => ({ async: false, value: "not-equal" })),
  () =>
    spyOn(globalThis, "setTimeout").mockImplementation(((look: () => void) =>
      looks.push(look)) as unknown as typeof setTimeout),
]
let spied: { mockRestore(): void }[] = []
afterEach(() => {
  for (const spy of spied.splice(0)) spy.mockRestore()
  looks.length = 0
})
/** A Worker without programs. */
async function emptyHost<Made extends SuspendHost>(
  Host: new (...given: ConstructorParameters<typeof SuspendHost>) => Made,
  options: Partial<HostOptions> = {},
): Promise<Made> {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const core = await modulesFor(coreNamed(process.env.LAB_CORE), coreFile, at)
  const memory = core ? wordsOf(core) : newMemory(at)
  formatFiles(memory, at, Durable.NO)
  const kernel = new Kernel(memory, at, 1)
  const nothing = { entries: [], bytes: new SharedArrayBuffer(0) }
  const notHere = (): never => {
    throw new Error("there is no program")
  }
  return new Host(kernel, new Files(memory, at, 1), new SystemImage(nothing), {
    compile: notHere,
    companion: notHere,
    core: core && ((around) => usualCore(core, around)),
    ...options,
  })
}
/** Each look at a call from another Worker fails with `fault`. */
function failLooks({ kernel }: SuspendHost, fault: () => Error): void {
  kernel.helpStarving = () => {
    throw fault()
  }
}
/** Makes the page. The Worker is told to stop when the answer is called. */
async function pageOf(host: SuspendHost): Promise<() => void> {
  const { kernel } = await besideHost(host, PAGE_OWNER)
  return () => kernel.condemn(host.kernel.worker)
}
/**
 * It has nothing to do, on a clock that stands still. That is the clock of all hosts in this file, so a test that waited for anything
 * from here on could find a look of another one among its own.
 */
async function idleHost(fault: () => Error) {
  const host = await emptyHost(SuspendHost)
  const tellToStop = await pageOf(host)
  spied = spies.map((spy) => spy())
  host.open()
  failLooks(host, fault)
  return { host, tellToStop }
}
/** Somebody wakes the Worker. */
const call = ({ kernel }: SuspendHost): unknown => Atomics.add(kernel.words, kernel.workerWakeAt, 1)
/** Somebody wakes the Worker, and then both of its looks come: one for the wake, and one after some time. */
function wake(host: SuspendHost, fault: string): void {
  for (const look of looks.splice(0)) {
    call(host)
    expect(look).toThrow(fault)
  }
}
test("a look that fails is followed by the next one", async () => {
  const { host } = await idleHost(() => new Error(FAULT))
  for (let round = 0; round < 3; round++) {
    expect(looks.length).toBe(2)
    wake(host, FAULT)
  }
  host.stop()
})
test("a Worker that was told to stop looks no more", async () => {
  const { host, tellToStop } = await idleHost(() => new Error(FAULT))
  tellToStop()
  wake(host, FAULT)
  expect(looks.length).toBe(0)
})
test("a call that wants the lock after its Worker was told to stop changes nothing, and gives the lock back", async () => {
  const host = await emptyHost(SuspendHost)
  const { kernel } = host
  const tellToStop = await pageOf(host)
  tellToStop()
  const before = kernel.procHigh
  expect(kernel.mutex.holder).toBe(0)
  expect(() => createHost(kernel, kernel.worker)).toThrow(Condemned)
  expect([kernel.procHigh, kernel.mutex.holder]).toEqual([before, 0])
})

/** Tells the host that a program has left its instance. */
class Told extends SuspendHost {
  hearsOf(image: Image, error: unknown): void {
    this.outcome(image, error)
  }
}
const [NOBODY, ITSELF, OTHER] = ["nobody", "the Worker itself", "somebody else"] as const
test.each([
  ["says that its Worker was told to stop", ITSELF, new Condemned(FAULT)],
  ["is something else", ITSELF, new TypeError(FAULT)],
  ["is something else", NOBODY, new TypeError(FAULT)],
  ["is something else", OTHER, new TypeError(FAULT)],
] as const)(
  "a Worker that was told to stop does nothing for a program whose call was cut off, when the error %s and %s has the lock",
  async (_, whose, cause) => {
    const said: string[] = []
    const host = await emptyHost(Told, { diagnostic: (text) => void said.push(text) })
    const { kernel, files } = host
    const tellToStop = await pageOf(host)
    const seat = newSeat(new Task(0, 1))
    // The function around the call ends the program with a trap, and the host gets only that.
    seat.broken.value = cause
    const image = { place: { seat } } as unknown as Image
    tellToStop()
    // It may have been cut off after it had won the lock once more. The page frees that.
    const other = new Kernel(kernel.memory, kernel.at, kernel.worker + 1)
    const words = { [ITSELF]: kernel.mutex.mine, [NOBODY]: 0, [OTHER]: other.mutex.mine }
    files.w[Head.LOCK] = words[whose]
    const hear = (): void => host.hearsOf(image, new WebAssembly.RuntimeError("unreachable"))
    expect(hear).toThrow(Condemned)
    expect({ over: seat.proc.over, lock: files.w[Head.LOCK], said }).toEqual({
      over: undefined,
      lock: words[whose],
      said: [],
    })
  },
)

/** Its programs are only functions. Each waits for a turn, as one does that finds its slice used up. */
class Steps extends SuspendHost {
  private readonly steps = new Map<Image, () => void>()
  add(step: () => void): void {
    const image = { lenders: [] as Snapshot[] } as unknown as Image
    this.steps.set(image, step)
    super.enter(image)
  }
  protected override enter(image: Image): void {
    this.steps.get(image)!()
  }
}
/** The turns that it has asked for come when the test wants them. */
async function steps() {
  const turns: (() => void)[] = []
  const askTurn = (turn: () => void): void => void turns.push(turn)
  return { turns, host: await emptyHost(Steps, { askTurn, sliceMs: -1 }) }
}
test("whoever waits behind a step that fails gets a turn, also when nobody else asks for one", async () => {
  const { turns, host } = await steps()
  const ran: string[] = []
  host.add(() => {
    throw new Error(FAULT)
  })
  host.add(() => ran.push("the other one"))
  expect(turns.shift()!).toThrow(FAULT)
  expect({ ran, turns: turns.length }).toEqual({ ran: [], turns: 1 })
  turns.shift()!()
  expect(ran).toEqual(["the other one"])
})
test("the same when the look before the steps fails", async () => {
  const { turns, host } = await steps()
  const ran: string[] = []
  host.add(() => ran.push("the only one"))
  failLooks(host, () => new Error(FAULT))
  call(host)
  expect(turns.shift()!).toThrow(FAULT)
  expect({ ran, turns: turns.length }).toEqual({ ran: [], turns: 1 })
  // Nobody has called again, so nothing fails now.
  turns.shift()!()
  expect(ran).toEqual(["the only one"])
})
