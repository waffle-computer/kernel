/**
 * A call of a program that is cut off in the middle of a change. The program ends by it, also one that catches all that can be
 * caught, and nothing of the call is left: others get the lock at once, and the next call finds nothing that this one has noted.
 */
import { orphansOf } from "../audit/handles.ts"
import { setProcessWord, endProcess, forkChild, ProcessCalls } from "../processes.ts"
import { expect, test as anyTest } from "bun:test"
import { ENOENT } from "../../../kernel/abi/wire.ts"
import { DASH, ENV, run, sh, type Terminal } from "./driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { whenStepped } from "../../../kernel/worker/stepped.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootReleased } from "../check.ts"
import { afterSteps, CombinedCalls, Files, Mishap } from "../core.ts"
import { Job, NONE, P, ProcState, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { PAGE, STEP_PAGES } from "../../../kernel/tables/store.ts"
import { Waiter } from "../../../kernel/worker/task/unfinished.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { testReleased as test } from "../program-tests.ts"
import { ALL_STEPS_HANG_MS, besideHost, sceneOf } from "../scene.ts"
import { broken } from "../world.ts"
import { auditKernel } from "../audit/kernel.ts"
import { auditFiles } from "../audit/files.ts"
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
  WRITES,
} from "./catching.ts"

const core = coreNamed(process.env.LAB_CORE)
/** Not from `test`: without the released programs that is this one already, which has no `skip` of its own. */
const { skip } = anyTest
/** The build that a page gets has no place where it could be cut off. */
const testSteps = core === Core.RUST ? skip : test
const testInRust = core === Core.CHECKED ? test : skip
/** For what breaks down in a function of the TypeScript core, which a program on another core doesn't come to. */
const testInTypeScript = core === Core.TYPESCRIPT ? test : skip

testSteps(
  "a program that traps with the lock has given it back before anything else happens",
  async () => {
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
    expect(auditKernel(kernel)).toEqual([])
  },
)

const PROGRAM = "/work/catching"
const fault = (): never => {
  throw new TypeError("a fault")
}
/** What a program ends with that has broken down, as one that traps does. */
const BROKEN = { code: 1, signal: 0 }
/** The first steps of a round one after the other, and then fewer and fewer of those that a long one has behind them. */
const STEPS = Array.from({ length: 24 }, (_, step) => step).concat(
  Array.from({ length: 23 }, (_, i) => 24 + Math.floor(1.6 ** i)),
)
async function put(host: SuspendHost, round: Round): Promise<void> {
  const { root } = await sceneOf(host)
  root.put(PROGRAM, catching(round, false), 0o755)
  root.put(QUIET, quiet(), 0o755)
}
const ENTER = new Uint8Array([13])
type OnReady = (terminal: Terminal) => void | Promise<void>
/** Lets the program's first round begin, after `onReady`. */
async function begin(terminal: Terminal, onReady: OnReady): Promise<void> {
  await onReady(terminal)
  terminal.type(ENTER)
}
/** Runs the program, or a `script` with it, and calls `onReady` while it waits before its first round. That begins after it. */
function runIt(
  host: SuspendHost,
  onReady: OnReady,
  script = `exec ${PROGRAM}`,
): ReturnType<typeof run> {
  let waiting: Terminal | undefined
  return run(host, {
    argv: [DASH, "-c", script],
    env: ENV,
    cwd: "/work",
    terminal: { rows: 24, columns: 80, onReady: (terminal) => void (waiting = terminal) },
    stdout: () => {
      const terminal = waiting
      // The terminal shows what is typed too.
      if (!terminal) return
      waiting = undefined
      void begin(terminal, onReady)
    },
    stderr: () => {},
  })
}

const STEP_BYTES = STEP_PAGES * PAGE
/** Puts the file there that a program empties in two steps. */
async function fill(host: SuspendHost): Promise<void> {
  const { root } = await sceneOf(host)
  root.put(`/${FRESH}`, new Uint8Array(2 * STEP_BYTES), 0o666)
}
const processes = ({ kernel }: SuspendHost): number =>
  Array.from({ length: kernel.procHigh }, (_, slot) => kernel.proc(slot, P.State)).filter(
    (state) => state !== ProcState.Free,
  ).length
/** Those that a program had started before still run when it ends. */
async function untilLeft(host: SuspendHost, count: number): Promise<void> {
  while (processes(host) > count) await Bun.sleep(1)
}
async function untilAllWait({ kernel: { words, worker } }: SuspendHost): Promise<void> {
  while (words[WORKER_BASE + worker * W.WORDS + W.Active]! > 0) await Bun.sleep(1)
}

interface Around {
  before?(host: SuspendHost): Promise<unknown>
  after?(host: SuspendHost): Promise<void>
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
    await after?.(host)
  }
  expect(held).toBeGreaterThan(0)
  expect(Array.from(holders)).toEqual([0])
  expect((await sh(host, "echo went on")).out).toBe("went on\n")
  expect(auditFiles(kernel, files).concat(auditKernel(kernel))).toEqual([])
}
const nameOf = (name: string): string =>
  `a program that ${name} ends by an error in a call, and nothing of the call is left`
for (const [name, round] of Object.entries(ROUNDS))
  testSteps(nameOf(name), () => cutOff(round), ALL_STEPS_HANG_MS)
for (const [name, round] of Object.entries(ROUNDS_IN_RUST))
  testInRust(nameOf(name), () => cutOff(round), ALL_STEPS_HANG_MS)
testInRust(
  "a program that empties a file ends by an error in a call, after a whole step",
  async () => {
    const sizes = new Set<number>()
    await cutOff(EMPTIES, {
      before: fill,
      after: async (host) => {
        const { root } = await sceneOf(host)
        sizes.add(root.look(`/${FRESH}`).size)
      },
    })
    expect(Array.from(sizes).toSorted((a, b) => a - b)).toEqual([0, STEP_BYTES, 2 * STEP_BYTES])
  },
)

/** More steps than the first write takes, in which the program behind the pipe is woken. */
const WAKING = 96
testInRust(
  "a program that waits goes on, also when the one that wakes it ends by an error in the middle of that",
  async () => {
    const host = await bootReleased({ stepped: true, diagnostic: () => {} })
    const { kernel } = host
    await put(host, WRITES)
    const count = processes(host)
    for (let step = 0; step < WAKING; step++) {
      // Only one is cut off. So that this can't be `cat`, all of them wait when it begins.
      const cut = afterSteps(step, Mishap.ERROR, kernel.words, kernel.worker, () =>
        whenStepped(undefined),
      )
      const onReady = async (): Promise<void> => {
        await untilAllWait(host)
        whenStepped(cut)
      }
      const ended = await runIt(host, onReady, `${PROGRAM} | cat`)
      whenStepped(undefined)
      expect([step, ended]).toEqual([step, { code: 0, signal: 0 }])
      await untilLeft(host, count)
    }
    expect(auditKernel(kernel)).toEqual([])
  },
)

/** How many programs and children of programs this Worker knows. */
const known = ({ kernel: { words, worker } }: SuspendHost): number =>
  words[WORKER_BASE + worker * W.WORDS + W.Load]!
testInRust(
  "a program that ends by an error before its child has begun takes that along",
  async () => {
    const host = await bootReleased({ stepped: true, diagnostic: () => {} })
    const { calls, kernel } = host
    await put(host, STARTS)
    const count = processes(host)
    const { spawnChild } = calls
    let cut = (): void => {}
    let asked = 0
    calls.spawnChild = (...given) => {
      asked++
      whenStepped(asked === 1 ? cut : undefined)
      // By now its first child has ended, and it would go on for ever.
      if (asked > 1) return fault()
      return spawnChild.apply(calls, given)
    }
    /** How often the child had a row already, and this Worker had not heard of it. */
    let unknown = 0
    let wasCut = true
    // Until all steps of the first round have had their turn.
    for (let step = 0; wasCut; step++) {
      wasCut = false
      const ended = await runIt(host, () => {
        const [others, running] = [known(host), processes(host)]
        asked = 0
        cut = afterSteps(step, Mishap.ERROR, kernel.words, kernel.worker, () => {
          whenStepped(undefined)
          wasCut = true
          unknown += Number(known(host) === others && processes(host) > running)
        })
      })
      expect([step, ended]).toEqual([step, BROKEN])
      await untilLeft(host, count)
    }
    expect(unknown).toBeGreaterThan(0)
    expect(auditKernel(kernel)).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)

test("a program that breaks down while it starts another one leaves those alone that were just sent here", async () => {
  const host = await bootReleased({ diagnostic: () => {} })
  const { calls, kernel } = host
  await put(host, STARTS)
  const count = processes(host)
  const { spawnChild } = calls
  const { changes } = kernel
  const { forgetChild } = changes
  let [sent, made] = [NONE, NONE]
  const ended: number[] = []
  calls.spawnChild = (p, request) => {
    calls.spawnChild = spawnChild
    // Another child, which has a job here that this Worker has not taken yet.
    sent = forkChild(kernel, p.slot)
    setProcessWord(kernel, sent, P.Job, Job.Exec)
    made = spawnChild.call(calls, p, request)
    return fault()
  }
  changes.forgetChild = (slot) => {
    changes.forgetChild = forgetChild
    ended.push(slot)
    // There is no program for that job, so nobody may take it.
    setProcessWord(kernel, sent, P.Job, Job.None)
    new ProcessCalls(kernel).forgetChild(slot)
    return true
  }
  expect(await runIt(host, () => {})).toEqual(BROKEN)
  expect(ended).toEqual([made])
  new ProcessCalls(kernel).forgetChild(sent)
  endProcess(kernel, sent, 0)
  await untilLeft(host, count)
  expect(auditKernel(kernel)).toEqual([])
})

/** What only a call in TypeScript has: the store's transaction and the notes of its Worker. */
function inTypeScript({ calls }: SuspendHost): CombinedCalls {
  if (calls instanceof CombinedCalls) return calls
  throw new Error("this Worker has no calls in TypeScript")
}
testInTypeScript(
  "what a call that broke down has noted does not count for the next one",
  async () => {
    const host = await bootReleased()
    const calls = inTypeScript(host)
    const { files, kernel } = calls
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
    expect(auditKernel(kernel)).toEqual([])
  },
)

testInTypeScript("a call that breaks down between two steps no longer keeps the file", async () => {
  const host = await bootReleased()
  const { files, kernel } = inTypeScript(host)
  await put(host, EMPTIES)
  await fill(host)
  const kept = (): number => orphansOf(files, kernel.worker).length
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
  expect(auditKernel(kernel)).toEqual([])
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
    const calls = inTypeScript(host)
    const files = calls.files as Breaking
    for (let step = 0; step < WORDS; step++) {
      const cutAt = (): void => void (files.left = step)
      // Its end closes this file, and that is the next change of files here.
      const ended = await runIt(host, cutAt, `exec ${PROGRAM} 5<${PROGRAM}`)
      expect([step, ended, broken(calls)]).toEqual([step, BROKEN, []])
    }
    expect((await sh(host, "echo went on")).out).toBe("went on\n")
  },
)

/** The one that has started the program, the program and its child. */
const WITH_CHILD = 3
/** Whether the child has its row, from now on. */
function childOf(host: SuspendHost): () => boolean {
  const before = processes(host)
  return () => processes(host) - before === WITH_CHILD
}
/** The child goes to its directory by `move`. The command that runs the program went to its own before, by the same call. */
function whenItMoves(host: SuspendHost, move: () => number): void {
  const { calls } = host
  const { workIn } = calls
  const isThere = childOf(host)
  calls.workIn = (...given) => {
    if (!isThere()) return workIn.apply(calls, given)
    calls.workIn = workIn
    return move()
  }
}
/** Such a program goes on for ever when nothing breaks down. So it ends when it asks for a second child. */
function onlyOneChild({ calls }: SuspendHost): void {
  const { spawnChild } = calls
  let asked = 0
  calls.spawnChild = (...given) => {
    if (asked++ > 0) return fault()
    return spawnChild.apply(calls, given)
  }
}
/** Where the start of a child breaks down: as soon as it has a row, and in a file action. */
const BREAKS: Readonly<Record<string, (host: SuspendHost, fault: () => never) => void>> = {
  "its Worker reads its row": (host, fault) => {
    const { kernel } = host
    const { proc } = kernel
    const isThere = childOf(host)
    kernel.proc = (slot, field) => {
      if (field !== P.Cpu || !isThere()) return proc.call(kernel, slot, field)
      kernel.proc = proc
      return fault()
    }
  },
  "its Worker greets it": (host, fault) => {
    const { files } = host
    const { greet } = files
    const isThere = childOf(host)
    files.greet = (slot) => {
      if (!isThere()) return greet.call(files, slot)
      files.greet = greet
      return fault()
    }
  },
  "it goes to its directory": (host, fault) => whenItMoves(host, fault),
}
/** As a call has it in the middle of a change. In TypeScript the store has begun one too. Answers whether this Worker has the lock. */
function takeLock({ calls, kernel }: SuspendHost): boolean {
  if (calls instanceof CombinedCalls) calls.files.begin()
  else kernel.take()
  return kernel.mutex.held()
}
for (const [name, breakIn] of Object.entries(BREAKS))
  test(`a child is gone when its parent's call breaks down while ${name}`, async () => {
    /** Who had the lock when the Worker said that the program had failed. */
    const holders = new Set<number>()
    const host = await bootReleased({
      diagnostic: () => void holders.add(host.kernel.mutex.holder),
    })
    await put(host, STARTS)
    const before = processes(host)
    let during = 0
    let faults = 0
    let held = false
    onlyOneChild(host)
    breakIn(host, () => {
      during = processes(host)
      faults++
      // The program ends by whatever is thrown in here, a failed check too.
      held = takeLock(host)
      return fault()
    })
    expect(await runIt(host, () => {})).toEqual(BROKEN)
    expect([faults, held]).toEqual([1, true])
    expect(Array.from(holders)).toEqual([0])
    expect([during - before, processes(host) - before]).toEqual([WITH_CHILD, 0])
    expect([host.kernel.mutex.holder, host.calls.caller]).toEqual([0, undefined])
    expect(auditKernel(host.kernel)).toEqual([])
  })

/** Where the end of a child that can't start breaks down: before anything has happened, in the middle, and at the last step. */
const UNFINISHED: Readonly<Record<string, (kernel: WorkerKernel, fault: () => never) => void>> = {
  "it leaves its parent": ({ changes }, fault) => {
    const { forgetChild } = changes
    changes.forgetChild = () => {
      changes.forgetChild = forgetChild
      return fault()
    }
  },
  "its Worker counts its programs": ({ changes }, fault) => {
    const { setLoad } = changes
    changes.setLoad = () => {
      changes.setLoad = setLoad
      return fault()
    }
  },
  "its row ends": (kernel, fault) => {
    const { end } = kernel
    kernel.end = () => {
      kernel.end = end
      return fault()
    }
  },
}
/** The next child finds no directory, and `then` comes before it hears of that. */
function refuse(host: SuspendHost, then: () => void): void {
  onlyOneChild(host)
  whenItMoves(host, () => {
    then()
    return -ENOENT
  })
}
for (const [name, breakIn] of Object.entries(UNFINISHED))
  test(`a child that can't start is gone also when its end breaks down while ${name}`, async () => {
    const host = await bootReleased()
    const { kernel } = host
    await put(host, STARTS)
    const before = processes(host)
    let faults = 0
    let during = 0
    refuse(host, () => {
      during = known(host)
      breakIn(kernel, () => {
        faults++
        return fault()
      })
    })
    expect(await runIt(host, () => {})).toEqual(BROKEN)
    expect([faults, processes(host) - before]).toEqual([1, 0])
    // The program and its child, and then nobody.
    expect([during, known(host)]).toEqual([2, 0])
    expect((await sh(host, "echo went on")).out).toBe("went on\n")
    expect(auditKernel(kernel)).toEqual([])
  })

test("whoever has the row of such a child next does not end with it", async () => {
  const host = await bootReleased()
  const { kernel } = host
  await put(host, STARTS)
  /** The one that runs the command, and is no part of it. */
  const outside = kernel.freeSlot()
  let rows: readonly number[] = []
  const { end } = kernel
  refuse(host, () => {
    kernel.end = (slot, status) => {
      kernel.end = end
      endProcess(kernel, slot, status)
      rows = [slot, forkChild(kernel, outside)]
      return fault()
    }
  })
  expect(await runIt(host, () => {})).toEqual(BROKEN)
  const [slot, next] = rows
  expect(next).toBe(slot!)
  expect(kernel.proc(next!, P.State)).toBe(ProcState.Running)
  endProcess(kernel, next!, 0)
  expect(auditKernel(kernel)).toEqual([])
})

test("a child that another Worker has already goes on there without its parent", async () => {
  const host = await bootReleased({ spread: Spread.BUSY })
  const { calls, kernel, image } = host
  const { root } = await sceneOf(host)
  root.put(PROGRAM, catching(STARTS, false), 0o755)
  // Another Worker takes only a program that it has, and those are the image's.
  root.symlink(DASH, QUIET)
  const { kernel: other, jobs } = await besideHost(host, kernel.worker + 1)
  const dash = image.entries.findIndex(({ name }) => name === "dash")
  expect(dash).toBeGreaterThanOrEqual(0)
  jobs.addModule(dash, Job.Exec)
  // Not before, or it would get the command itself, which it never begins.
  const { spawnChild } = calls
  calls.spawnChild = (...given) => {
    calls.spawnChild = spawnChild
    jobs.begin()
    return spawnChild.apply(calls, given)
  }
  let child = NONE
  const { dispatchJob } = kernel
  kernel.dispatchJob = (slot, job, queue) => {
    if (!dispatchJob.call(kernel, slot, job, queue)) return false
    if (job.module !== dash || job.kind !== Job.Exec) return true
    kernel.dispatchJob = dispatchJob
    child = slot
    return fault()
  }
  let out = ""
  const { promise: parentIsOver, resolve } = Promise.withResolvers<void>()
  const ended = run(host, {
    argv: [DASH, "-c", `${PROGRAM} & wait $!; echo status $?`],
    env: ENV,
    cwd: "/work",
    stdout: (bytes) => {
      out += new TextDecoder().decode(bytes)
      if (out.endsWith("\n") && out.includes("status")) resolve()
    },
    stderr: () => {},
  })
  await parentIsOver
  expect(out).toBe("ready\nstatus 1\n")
  expect([kernel.proc(child, P.State), kernel.proc(child, P.Worker)]).toEqual([
    ProcState.Running,
    other.worker,
  ])
  // It has the output of the command, which is over only now, when the browser has ended that Worker.
  await kernel.recover(other.worker)
  expect(await ended).toEqual({ code: 0, signal: 0 })
  expect(auditKernel(kernel)).toEqual([])
})
