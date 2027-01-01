/**
 * What another Worker or the page sends begins on the stack of a program that is about to wait here, and that can be nearly
 * full. If the new one has to wait itself before it runs, nobody would hear what fails in there, or it would end with `ENOMEM`.
 */
import { wakeProcess } from "../wakes.ts"
import { HostSignals } from "../host-signals.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { countPages } from "../given-memory.ts"
import { expect, test } from "bun:test"
import { ENV, run, sh } from "./driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import type { Image } from "../../../kernel/worker/program.ts"
import { MOST_ON_TOP, SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { pageOn } from "../apps/page.ts"
import { bootReleased, bootWith } from "../check.ts"
import { Job, NONE, P, Signal } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { testReleased } from "../program-tests.ts"
import { besideHost } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"
import { napping } from "./threaded.ts"

/** Too large to be compiled at once. */
const LARGE = ["bash", "cat", "cp", "cut"]
/** In pages: room for everything, and what the other Worker keeps until somebody needs it. */
const AMPLE = 1 << 17
const KEPT = 2000
const STOPPED_MS = 20
const TIMEOUT_MS = 60_000
/** Arguments that each round leaves on the stack in addition. */
const FILLING_STEP = 128
/** Threads of one program that are all there when its first one begins to wait. */
const AT_ONCE = 60
/** The status of a program that its full stack has ended. */
const CUT_OFF = 128 + Signal.SEGV

// Each argument takes eight bytes. Descend 64 KiB only when twice that fits, leaving room
// for the Worker's own stack check even as the engine changes the size of its frames.
const PADDING = Array.from({ length: 8192 }, () => undefined)
const PROBE = PADDING.concat(PADDING)
type Descend = (wait: (blocks: number) => Promise<void>) => Promise<void>
/** Tells `wait` how many times it has put down `PADDING`. */
function nearLimit(wait: (blocks: number) => Promise<void>, blocks = 0): Promise<void> {
  try {
    Reflect.apply(() => {}, undefined, PROBE)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return wait(blocks)
  }
  // Keep the arguments on the stack across the recursive call, even with tail calls.
  const deeper = () => ({ waiting: nearLimit(wait, blocks + 1) })
  return Reflect.apply(deeper, undefined, PADDING).waiting
}

/** Calls `wait` below `filling`, which stays on the stack until it answers. */
function onTop(filling: readonly undefined[], wait: () => Promise<void>): Promise<void> {
  const held = () => ({ waiting: wait() })
  return Reflect.apply(held, undefined, filling).waiting
}

/** As many arguments as JavaScriptCore passes in one call. */
const MOST = Array.from({ length: 1 << 16 }, () => undefined)
/** Puts down `count` arguments in few calls, because the engine changes the size of each frame when it compiles it. */
function below(count: number, wait: () => Promise<void>): Promise<void> {
  if (count === 0) return wait()
  const filling = MOST.slice(0, count)
  return onTop(filling, () => below(count - filling.length, wait))
}

class Narrow extends SuspendHost {
  /** Happens just before the next program waits on a nearly full stack. */
  comes: (() => void) | undefined
  /** Fills the stack until it is nearly full. */
  descend: Descend = nearLimit
  /** Takes even more of that stack. */
  filling: readonly undefined[] = []
  /** Jobs taken and waits begun before that stack unwound. */
  readonly onStack: { taken: number; suspends: number }[] = []
  /** Happens when a program is about to be compiled that takes long. */
  compiles = (): void => {}
  /** Happens when a program has to stand still before it runs. */
  stands = (): void => {}
  /** Happens when a program begins. */
  begins = (): void => {}
  /** When each program had to look again as it began. */
  readonly deadlines: number[] = []

  override wait(p: Task): Promise<void> {
    const { comes } = this
    if (!comes || p.outside || p.yielding) return super.wait(p)
    this.comes = undefined
    comes()
    const { taken, suspends } = this.counters
    let waiting: Promise<void>
    try {
      waiting = this.descend(() => onTop(this.filling, () => super.wait(p)))
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      // No room even to begin that wait, so `onStack` doesn't get it.
      return super.wait(p)
    }
    this.onStack.push({
      taken: this.counters.taken - taken,
      suspends: this.counters.suspends - suspends,
    })
    return waiting
  }
  protected override enter(first: Image): void {
    this.deadlines.push(first.place.seat.proc.deadline)
    this.begins()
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

/** A Worker, and the tables as another one sees them. */
async function bootNarrow() {
  const memory = { pages: AMPLE, spare: 0, small: 256, shared: 1024 }
  const given = {
    Host: Narrow,
    memory,
    spread: Spread.BUSY,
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
/** Counts how many programs begin on the stack of one another. */
class Stacked extends SuspendHost {
  most = 0
  begun = 0
  private depth = 0
  protected override enter(first: Image): void {
    this.begun++
    this.most = Math.max(this.most, ++this.depth)
    try {
      super.enter(first)
    } finally {
      this.depth--
    }
  }
}

/** With another Worker, which takes each shell in the background and sends it back once somebody waits for that. */
async function withSender(arrives = (_slot: number): void => {}) {
  const { host, other, memory } = await bootNarrow()
  const { kernel, image } = host
  const jobs = new WorkerJobs(other)
  jobs.begin()
  const dash = image.entries.findIndex(({ name }) => name === "dash")
  jobs.addModule(dash, Job.Exec)
  const { dispatchJob } = kernel
  kernel.dispatchJob = (slot, job, queue) => {
    if (!dispatchJob.call(kernel, slot, job, queue)) return false
    host.comes = () => {
      jobs.giveJob(slot, kernel.worker, job)
      jobs.setIdle(true)
      arrives(slot)
    }
    return true
  }
  /** The other Worker never begins what it gets, so it looks idle only once the command runs here. */
  const command = (script: string): ReturnType<typeof sh> => {
    jobs.setIdle(false)
    host.begins = () => {
      host.begins = () => {}
      jobs.setIdle(true)
    }
    return sh(host, script)
  }
  const waitFor = async (script: string, shells = 1): Promise<void> => {
    const { status } = await command(`dash -c '${script}' & wait "$!"`)
    expect(status).toBe(0)
    // The job arrived on the padded stack. Only shells already running may wait there.
    expect(host.onStack.splice(0)).toEqual([{ taken: 1, suspends: shells }])
    expect(kernel.isIdle(kernel.worker, dash, Job.Exec)).toBe(true)
    expect(auditKernel(kernel)).toEqual([])
  }
  return { host, other, memory, command, waitFor }
}

testReleased(
  "a program that waits for memory is not lost when it begins on a stack that is nearly full",
  async () => {
    let released = 0
    const { host, other, memory, waitFor } = await withSender(() => {
      countPages(other, KEPT)
      // Shells that have ended leave theirs for the next ones.
      host.slots.makeRoom()
      memory.pages = host.kernel.memoryHeld()
      // The request must come on the padded stack, before this turn gives way.
      queueMicrotask(() => other.helpStarving())
    })
    other.onStarving = () => {
      countPages(other, -KEPT)
      released++
    }
    await waitFor(":")
    expect(released).toBe(1)
  },
  TIMEOUT_MS,
)
testReleased(
  "nor is one that waits for the compiler",
  async () => {
    const { host, other, waitFor } = await withSender()
    let count = 0
    host.compiles = () => {
      count++
      // This Worker has something to look at when that begins to wait.
      other.starve(false)
    }
    // Both shells wait, one for the other and the second for the command it forked.
    for (const command of LARGE) await waitFor(`${command} --version; :`, 2)
    expect(count).toBe(LARGE.length)
  },
  TIMEOUT_MS,
)
testReleased(
  "nor is one that is stopped before it begins",
  async () => {
    let stopped = NONE
    /** Who has started it. */
    let shell = NONE
    let count = 0
    const { host, other, waitFor } = await withSender((slot) => {
      stopped = other.proc(slot, P.Pid)
      shell = other.proc(slot, P.Parent)
      new HostSignals(other).kill(stopped, Signal.STOP, shell)
    })
    host.stands = () => {
      count++
      setTimeout(() => new HostSignals(other).kill(stopped, Signal.CONT, shell), STOPPED_MS)
      // This Worker has something to look at when that begins to wait.
      other.starve(false)
    }
    await waitFor(":")
    expect(count).toBeGreaterThan(0)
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
    await sh(host, "sleep 0; cut --version")
    let count = 0
    const waits: typeof workIn = (p, ...given) => {
      if (count++ > 0) return workIn.call(calls, p, ...given)
      setTimeout(() => wakeProcess(kernel, p.slot), 1)
      // This Worker has something to look at when that begins to wait.
      other.starve(false)
      return kernel.blockUntil(p.slot)
    }
    host.comes = () => {
      // The shell that waits here has gone to its own folder by the same call before.
      calls.workIn = waits
      void page.start("/usr/bin/cut", { argv: ["cut", "--version"] })
    }
    const { status } = await sh(host, "sleep 0.02")
    expect(status).toBe(0)
    expect((await page.ended())[1]).toBe(0)
    expect(host.onStack).toEqual([{ taken: 1, suspends: 1 }])
    expect(auditKernel(kernel)).toEqual([])
    expect(count).toBe(2)
  },
  TIMEOUT_MS,
)
testReleased("a program that gets its memory at once begins without a deadline", async () => {
  const { host, other, memory, waitFor } = await withSender(() => {
    countPages(other, KEPT)
    host.slots.makeRoom()
    memory.pages = host.kernel.memoryHeld()
  })
  const { kernel } = host
  const { starve } = kernel
  let count = 0
  kernel.starve = (all) => {
    starve.call(kernel, all)
    if (count++ === 0) countPages(other, -KEPT)
  }
  await waitFor(":")
  expect(count).toBe(1)
  expect(new Set(host.deadlines)).toEqual(new Set([Infinity]))
})
// How much room a wait needs changes when the engine compiles it. So this measures nothing and tries every depth.
testReleased(
  "whatever room is left, a program without enough of it to wait takes no job",
  async () => {
    const { host, command } = await withSender()
    // The first round chooses the number of blocks for all. With another one the room would jump past what this looks for.
    host.descend = (wait) =>
      nearLimit((blocks) => {
        host.descend = (next) => below(blocks * PADDING.length, () => next(blocks))
        return wait(blocks)
      })
    const outcomes = new Set<string>()
    let began = true
    for (let length = 0; began; length += FILLING_STEP) {
      host.filling = Array.from({ length }, () => undefined)
      const { out, status } = await command(`dash -c "echo ran" & wait "$!"`)
      // The job is not lost, even when the shell that was to wait for it is.
      expect(out).toBe("ran\n")
      const [wait] = host.onStack.splice(0)
      began = wait !== undefined
      if (wait) outcomes.add(`took ${wait.taken}, ended with ${status}`)
    }
    // Some had the room and some did not, or this has tried nothing.
    expect(outcomes).toEqual(new Set(["took 1, ended with 0", `took 0, ended with ${CUT_OFF}`]))
    expect(auditKernel(host.kernel)).toEqual([])
  },
  TIMEOUT_MS,
)
test(
  "many threads that begin to wait at once don't fill the stack of the first one",
  async () => {
    const path = "/bin/meets"
    const program = napping(AT_ONCE)
    const host = (await bootWith([{ id: "meets", path, aliases: [] }], () => program, undefined, {
      Host: Stacked,
      spread: Spread.BUSY,
    })) as Stacked
    const { code, signal } = await run(host, {
      argv: [path],
      env: ENV,
      cwd: "/",
      stdout: () => {},
      stderr: () => {},
    })
    expect({ code, signal }).toEqual({ code: 0, signal: 0 })
    expect(host.begun).toBeGreaterThan(AT_ONCE)
    // Some do begin on top of each other, because a turn for each would take longer.
    expect(host.most).toBeGreaterThan(MOST_ON_TOP / 2)
    expect(host.most).toBeLessThanOrEqual(MOST_ON_TOP + 1)
    expect(auditKernel(host.kernel)).toEqual([])
  },
  TIMEOUT_MS,
)
