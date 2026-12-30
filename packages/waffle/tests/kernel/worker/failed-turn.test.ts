/** Something in a Worker's own loop throws. No program is to blame, and all of them go on. */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { condemn } from "./children.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { createHost } from "../processes.ts"
import { afterEach, expect, spyOn, test } from "bun:test"
import { newSeat } from "../../../kernel/abi/placement.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { sh } from "./driver.ts"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import type { Image, Snapshot } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootReleased, usualCore } from "../check.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { Files, Kernel, formatFiles } from "../core.ts"
import { Head, Durable } from "../../../kernel/tables/store.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { memoryFor } from "../page/api/memory.ts"
import { testReleased } from "../program-tests.ts"
import { besideHost } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"

const FAULT = "says the test"
const injected = new Error(FAULT)
function expectInjected(call: () => void): void {
  try {
    call()
  } catch (error) {
    expect(error).toBe(injected)
    return
  }
  throw new Error("The injected failure was lost")
}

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
      if (isInTurn && seen.caught < FAILURES) throw injected
    }
  }
  const take = (turn: () => void): void => {
    isInTurn = true
    try {
      turn()
    } catch (error) {
      if (error !== injected) throw error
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
    const { out, status } = await sh(host, `(${FORKS}) & (${FORKS}) & (${FORKS}) & wait; echo all`)
    expect(status).toBe(0)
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
function emptyHost<Made extends SuspendHost>(
  Host: new (...given: ConstructorParameters<typeof SuspendHost>) => Made,
  options: Partial<HostOptions> = {},
): Made {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const { core, memory } = memoryFor(at)
  formatFiles(memory, at, Durable.NO)
  const kernel = new Kernel(memory, at, 1)
  const nothing = { entries: [], bytes: new SharedArrayBuffer(0) }
  const notHere = (): never => {
    throw new Error("there is no program")
  }
  return new Host(kernel, new Files(memory, at, kernel.worker + 1), new SystemImage(nothing), {
    compile: notHere,
    companion: notHere,
    core: core && ((around) => usualCore(core, around)),
    ...options,
  })
}
/** Each look at a call from another Worker throws the injected error. */
function failLooks({ kernel }: SuspendHost): void {
  kernel.helpStarving = () => {
    throw injected
  }
}
/** Makes the page. The Worker is told to stop when the answer is called. */
async function pageOf(host: SuspendHost): Promise<() => void> {
  const { kernel } = await besideHost(host, PAGE_OWNER)
  return () => condemn(kernel, host.kernel.worker)
}
/**
 * It has nothing to do, on a clock that stands still. That is the clock of all hosts in this file, so a test that waited for anything
 * from here on could find a look of another one among its own.
 */
async function idleHost() {
  const host = emptyHost(SuspendHost)
  const tellToStop = await pageOf(host)
  spied = spies.map((spy) => spy())
  host.open()
  failLooks(host)
  return { host, tellToStop }
}
/** Somebody wakes the Worker. */
const call = ({ kernel }: SuspendHost): unknown => Atomics.add(kernel.words, kernel.workerWakeAt, 1)
/** Somebody wakes the Worker, and then both of its looks come: one for the wake, and one after some time. */
function wake(host: SuspendHost): void {
  for (const look of looks.splice(0)) {
    call(host)
    expectInjected(look)
  }
}
test("a look that fails is followed by the next one", async () => {
  const { host } = await idleHost()
  for (let round = 0; round < 3; round++) {
    expect(looks.length).toBe(2)
    wake(host)
  }
  host.stop()
})
test("a Worker that was told to stop looks no more", async () => {
  const { host, tellToStop } = await idleHost()
  expect(looks.length).toBe(2)
  tellToStop()
  wake(host)
  expect(looks.length).toBe(0)
})
test("a call that wants the lock after its Worker was told to stop changes nothing, and gives the lock back", async () => {
  const host = emptyHost(SuspendHost)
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
    const host = emptyHost(Told, { diagnostic: (text) => void said.push(text) })
    const { kernel, files } = host
    const tellToStop = await pageOf(host)
    const seat = newSeat(makeTask(0, 1))
    // The function around the call ends the program with a trap, and the host gets only that.
    seat.broken.value = cause
    const image = { place: { seat } } as unknown as Image
    tellToStop()
    // It may have been cut off after it had won the lock once more. The page frees that.
    const holder = whose === OTHER ? kernel.worker + 1 : kernel.worker
    const lock = new LockKeeper(kernel, holder)
    if (whose !== NOBODY) expect(lock.winOnceMore()).toBe(true)
    const before = files.w[Head.LOCK]
    const hear = (): void => host.hearsOf(image, new WebAssembly.RuntimeError("unreachable"))
    try {
      expect(hear).toThrow(Condemned)
      expect({ over: seat.proc.over, lock: files.w[Head.LOCK], said }).toEqual({
        over: undefined,
        lock: before,
        said: [],
      })
    } finally {
      if (whose !== NOBODY) lock.drop()
    }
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
function steps() {
  const turns: (() => void)[] = []
  const askTurn = (turn: () => void): void => void turns.push(turn)
  return { turns, host: emptyHost(Steps, { askTurn, sliceMs: -1 }) }
}
test("whoever waits behind a step that fails gets a turn, also when nobody else asks for one", () => {
  const { turns, host } = steps()
  const ran: string[] = []
  host.add(() => {
    throw injected
  })
  host.add(() => ran.push("the other one"))
  expectInjected(turns.shift()!)
  expect({ ran, turns: turns.length }).toEqual({ ran: [], turns: 1 })
  turns.shift()!()
  expect(ran).toEqual(["the other one"])
})
test("the same when the look before the steps fails", () => {
  const { turns, host } = steps()
  const ran: string[] = []
  host.add(() => ran.push("the only one"))
  failLooks(host)
  call(host)
  expectInjected(turns.shift()!)
  expect({ ran, turns: turns.length }).toEqual({ ran: [], turns: 1 })
  // Nobody has called again, so nothing fails now.
  turns.shift()!()
  expect(ran).toEqual(["the only one"])
})
