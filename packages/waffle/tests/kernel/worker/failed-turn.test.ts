/** Something in a Worker's own loop throws. No program is to blame, and all of them go on. */
import { afterEach, expect, spyOn, test } from "bun:test"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import type { Image, Snapshot } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootReleased } from "../check.ts"
import { Condemned, Files, Kernel, SharedStore, kernelLayout, newMemory } from "../core.ts"
import { testReleased } from "../program-tests.ts"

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
    expect(host.kernel.audit()).toEqual([])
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
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const kernel = new Kernel(memory, at, 1)
  const nothing = { entries: [], bytes: new SharedArrayBuffer(0) }
  const notHere = (): never => {
    throw new Error("there is no program")
  }
  return new Host(kernel, new Files(memory, at, 1), new SystemImage(nothing), {
    compile: notHere,
    companion: notHere,
    ...options,
  })
}
/** Each look at a call from another Worker fails with `fault`. */
function failLooks({ kernel }: SuspendHost, fault: () => Error): void {
  kernel.helpStarving = () => {
    throw fault()
  }
}
/** It has nothing to do, on a clock that stands still. */
function idleHost(fault: () => Error): SuspendHost {
  spied = spies.map((spy) => spy())
  const host = emptyHost(SuspendHost)
  host.open()
  failLooks(host, fault)
  return host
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
test("a look that fails is followed by the next one", () => {
  const host = idleHost(() => new Error(FAULT))
  for (let round = 0; round < 3; round++) {
    expect(looks.length).toBe(2)
    wake(host, FAULT)
  }
  host.stop()
})
test("a Worker that was told to stop looks no more", () => {
  const host = idleHost(() => new Condemned(FAULT))
  wake(host, FAULT)
  expect(looks.length).toBe(0)
})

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
    throw new Error(FAULT)
  })
  host.add(() => ran.push("the other one"))
  expect(turns.shift()!).toThrow(FAULT)
  expect({ ran, turns: turns.length }).toEqual({ ran: [], turns: 1 })
  turns.shift()!()
  expect(ran).toEqual(["the other one"])
})
test("the same when the look before the steps fails", () => {
  const { turns, host } = steps()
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
