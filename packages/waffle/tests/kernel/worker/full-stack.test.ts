/**
 * What another Worker or the page sends begins on the stack of a program that is about to wait here, and that can be nearly
 * full. If the new one has to wait itself before it runs, nobody would hear what fails in there, or it would end with `ENOMEM`.
 */
import { expect } from "bun:test"
import { sh } from "../../../kernel/worker/driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import type { Image } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { pageOn } from "../apps/page.ts"
import { bootReleased } from "../check.ts"
import { Job, NONE, P, Signal, type Task } from "../core.ts"
import { testReleased } from "../program-tests.ts"
import { besideHost } from "../scene.ts"

/** In bytes. Without a stack of its own, a new program was lost from the least one on that a shell needs to wait, and for 1,800 more. */
const MORE = [256, 768, 1280, 1792]
const AMPLE_STACK = 1 << 16
const STEP = 128
/** Too large to be compiled at once, and one for each of these. */
const LARGE = ["bash", "cat", "cp", "cut"]
/** In pages: room for everything, and what the other Worker keeps until somebody needs it. */
const AMPLE = 1 << 17
const KEPT = 2000
const STOPPED_MS = 20
const TIMEOUT_MS = 60_000

const ARGUMENT_BYTES = 8
const ARGUMENTS = Array.from({ length: 50_000 }, () => undefined)
/** Calls `work` below so many arguments. They lie on the stack, and take the same there however far the call is compiled. */
function padded<Answer>(count: number, work: () => Answer): Answer {
  // JavaScriptCore drops a frame before a call that is only returned, so this one has something left to do.
  const held = (): { readonly answer: Answer } => ({ answer: work() })
  return Reflect.apply(held, undefined, ARGUMENTS.slice(0, count)).answer
}
function fits(count: number): boolean {
  try {
    padded(count, () => {})
    return true
  } catch {
    return false
  }
}
/** Does `work` where the stack has room for only about `left` more bytes. */
function withLeft<Answer>(left: number, work: () => Answer): Answer {
  const { length } = ARGUMENTS
  if (fits(length)) return padded(length, () => withLeft(left, work))
  let most = 0
  for (let step = length >> 1; step > 0; step >>= 1) if (fits(most + step)) most += step
  return padded(Math.max(0, most - left / ARGUMENT_BYTES), work)
}

class Narrow extends SuspendHost {
  /** Happens just before the next program waits, which has room for `bytesLeft` then. */
  comes: (() => void) | undefined
  bytesLeft = 0
  /** Happens when a program is about to be compiled that takes long. */
  compiles = (): void => {}
  /** Happens when a program has to stand still before it runs. */
  stands = (): void => {}
  /** When each program had to look again as it began. */
  readonly deadlines: number[] = []

  override wait(p: Task): Promise<void> {
    const { comes } = this
    if (!comes || p.outside || p.yielding) return super.wait(p)
    this.comes = undefined
    comes()
    return withLeft(this.bytesLeft, () => super.wait(p))
  }
  protected override enter(first: Image): void {
    this.deadlines.push(first.place.seat.proc.deadline)
    super.enter(first)
  }
  protected override mayRun(p: Task): boolean {
    const may = super.mayRun(p)
    if (!may) this.stands()
    return may
  }
  protected override compilesLater(bytes: Uint8Array): boolean {
    const takesLong = super.compilesLater(bytes)
    if (takesLong) this.compiles()
    return takesLong
  }
}

/** The least that a program needs to wait. That gets less when the engine has compiled what runs often. */
async function leastFor(canWait: (bytesLeft: number) => Promise<boolean>): Promise<number> {
  let low = 0
  let high = AMPLE_STACK
  while (high - low > STEP) {
    const middle = (low + high) >> 1
    if (await canWait(middle)) high = middle
    else low = middle
  }
  return high
}

/** A Worker, and the tables as another one sees them. */
async function bootNarrow() {
  const memory = { pages: AMPLE, spare: 0, small: 256, shared: 1024 }
  const given = {
    Host: Narrow,
    memory,
    spread: Spread.BUSY,
    diagnostic: () => {},
    // Keep the child on its parent's instance until it dispatches the job. If a time slice splits them,
    // the parent can already be asleep when the sender installs its callback for the next wait.
    sliceMs: Infinity,
    lentSliceMs: Infinity,
    sharedSliceMs: Infinity,
    wakeSliceMs: Infinity,
  }
  const host = (await bootReleased(given)) as Narrow
  const { kernel } = host
  const other = (await besideHost(host, kernel.worker + 1)).kernel
  return { host, other, memory }
}
/** With another Worker, which takes each shell in the background and sends it back once somebody waits for that. */
async function withSender(arrives = (_slot: number): void => {}) {
  const { host, other, memory } = await bootNarrow()
  const { kernel, image } = host
  other.begin()
  const dash = image.entries.findIndex(({ name }) => name === "dash")
  other.addModule(dash, Job.Exec)
  const { dispatchJob } = kernel
  kernel.dispatchJob = (slot, job, queue) => {
    if (!dispatchJob.call(kernel, slot, job, queue)) return false
    host.comes = () => {
      other.giveJob(slot, kernel.worker, job)
      other.setIdle(true)
      arrives(slot)
    }
    return true
  }
  /** Whether a shell can wait for another one that runs `script`. It ends when its stack is full. */
  const canWait = async (script: string, bytesLeft: number): Promise<boolean> => {
    host.bytesLeft = bytesLeft
    const { status } = await sh(host, `dash -c '${script}' & wait; :`)
    expect(kernel.isIdle(kernel.worker, dash, Job.Exec)).toBe(true)
    expect(kernel.audit()).toEqual([])
    return status === 0
  }
  const least = (): Promise<number> => leastFor((left) => canWait(":", left))
  return { host, other, memory, canWait, least }
}

testReleased(
  "a program that waits for memory is not lost when it begins on a stack that is nearly full",
  async () => {
    let released = 0
    let isShort = false
    const { host, other, memory, canWait, least } = await withSender(() => {
      if (!isShort) return
      other.countMemory(KEPT)
      // Shells that have ended leave theirs for the next ones.
      host.slots.makeRoom()
      memory.pages = host.kernel.memoryHeld()
      // The request must come on the padded stack, before this turn gives way.
      queueMicrotask(() => other.helpStarving())
    })
    other.onStarving = () => {
      other.countMemory(-KEPT)
      released++
    }
    for (const [i, more] of MORE.entries()) {
      const left = (await least()) + more
      isShort = true
      expect(await canWait(":", left)).toBe(true)
      expect(released).toBe(i + 1)
      isShort = false
      memory.pages = AMPLE
    }
  },
  TIMEOUT_MS,
)
testReleased(
  "nor is one that waits for the compiler",
  async () => {
    const { host, other, canWait, least } = await withSender()
    let count = 0
    host.compiles = () => {
      count++
      // This Worker has something to look at when that begins to wait.
      other.starve(false)
    }
    for (const [i, more] of MORE.entries())
      expect(await canWait(`${LARGE[i]} --version; :`, (await least()) + more)).toBe(true)
    expect(count).toBe(MORE.length)
  },
  TIMEOUT_MS,
)
testReleased(
  "nor is one that is stopped before it begins",
  async () => {
    let isStopped = false
    let stopped = NONE
    /** Who has started it. */
    let shell = NONE
    let count = 0
    const { host, other, canWait, least } = await withSender((slot) => {
      if (!isStopped) return
      stopped = other.proc(slot, P.Pid)
      shell = other.proc(slot, P.Parent)
      other.kill(stopped, Signal.STOP, shell)
    })
    host.stands = () => {
      count++
      setTimeout(() => other.kill(stopped, Signal.CONT, shell), STOPPED_MS)
      // This Worker has something to look at when that begins to wait.
      other.starve(false)
    }
    for (const more of MORE) {
      const left = (await least()) + more
      isStopped = true
      expect(await canWait(":", left)).toBe(true)
      isStopped = false
    }
    expect(count).toBeGreaterThanOrEqual(MORE.length)
  },
  TIMEOUT_MS,
)
testReleased(
  "nor does a command of the page fail that waits for its folder there",
  async () => {
    const { host, other } = await bootNarrow()
    const { kernel, calls } = host
    const page = await pageOn(host)
    const { workIn } = calls
    let isAway = false
    let count = 0
    calls.workIn = (p, ...given) => {
      if (!isAway) return workIn.call(calls, p, ...given)
      isAway = false
      count++
      setTimeout(() => kernel.wakeProcess(p.slot), 1)
      // This Worker has something to look at when that begins to wait.
      other.starve(false)
      return kernel.blockUntil(p.slot)
    }
    /** Whether a program can wait when the page starts a command just before, and how that ends. */
    const canWait = async (bytesLeft: number): Promise<boolean> => {
      host.bytesLeft = bytesLeft
      // Nothing else may wake the program that is about to wait: then this Worker would be busy, and take the command later.
      host.comes = () => void page.start("/usr/bin/cut", { argv: ["cut", "--version"] })
      const { status } = await sh(host, "sleep 0.02")
      expect((await page.ended())[1]).toBe(0)
      expect(kernel.audit()).toEqual([])
      return status === 0
    }
    await sh(host, "sleep 0; cut --version")
    for (const more of MORE) {
      const left = (await leastFor(canWait)) + more
      isAway = true
      expect(await canWait(left)).toBe(true)
    }
    expect(count).toBe(MORE.length)
  },
  TIMEOUT_MS,
)
testReleased("a program that gets its memory at once begins without a deadline", async () => {
  const { host, other, memory, canWait } = await withSender(() => {
    other.countMemory(KEPT)
    host.slots.makeRoom()
    memory.pages = host.kernel.memoryHeld()
  })
  const { kernel } = host
  const { starve } = kernel
  let count = 0
  kernel.starve = (all) => {
    starve.call(kernel, all)
    if (count++ === 0) other.countMemory(-KEPT)
  }
  expect(await canWait(":", AMPLE_STACK)).toBe(true)
  expect(count).toBe(1)
  expect(new Set(host.deadlines)).toEqual(new Set([Infinity]))
})
