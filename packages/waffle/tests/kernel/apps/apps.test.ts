/** Commands as trees: their start in one step, their end, and their numbers. The tables only, no program runs. */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { appCount, endApp } from "./trees.ts"
import { createHost, startFor } from "../processes.ts"
import { afterAll, beforeEach, expect, test } from "bun:test"
import { packStart, type StartRequest, unpackStart } from "../../../kernel/worker/start-request.ts"
import { ChildCode, Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { codeOf, notStarted, startErrnoOf, valueOf } from "../../../kernel/abi/child-status.ts"
import {
  Errno,
  exited,
  FD_PREOPEN,
  G,
  Job,
  NONE,
  P,
  PAGE_OWNER,
  PROC_BASE,
  ProcState,
} from "../../../kernel/tables/layout.ts"
import { Start } from "../../../kernel/tables/apps.ts"
import { copyOf, differences, restore, tablesOf } from "../compared-tables.ts"
import { chooseForFile, testSteps } from "../scene.ts"
import { broken, makeWorld, newWorker, OTHER, type World } from "../world.ts"
import { auditKernel } from "../audit/kernel.ts"

await chooseForFile(afterAll)

const [FIRST_OWN, ROOT_FD] = [8, 3]
const BLOCK_BYTES = 65_536
/** What a request begins with. All behind it needs blocks. */
const START_BYTES = Start.WORDS * Int32Array.BYTES_PER_ELEMENT
const world = makeWorld()
const { words, at, tasks } = world
/** What happens at each step of the page and of the Worker that runs the programs. */
let step: (() => void) | undefined
const stepped = (number: number) =>
  newWorker(world.kernel.memory, at, number, tasks, () => step?.())
const { kernel: page, processes: pageProcesses } = stepped(PAGE_OWNER)
/** The number of that Worker. Nobody else here has it. */
const RUNNER = 4
const { kernel: worker, jobs, processes } = stepped(RUNNER)
/** Another Worker, which recovers what one has left. */
const { kernel: other } = newWorker(world.kernel.memory, at, OTHER, tasks)
const self = createHost(page, PAGE_OWNER)
const taskOf = (slot: number): Task => makeTask(slot, page.proc(slot, P.Pid))
const owner = taskOf(self)
expect(world.by.chdir(owner, "/")).toBe(0)
const [read, write] = world.by.pipe(owner)
const input = world.by.dup(owner, read, FIRST_OWN, false, true)
const output = world.by.dup(owner, write, FIRST_OWN, false, true)
expect([input, output]).toEqual([FIRST_OWN, FIRST_OWN + 1])
expect(world.by.close(owner, read)).toBe(0)
expect(world.by.close(owner, write)).toBe(0)
expect(world.by.dup(owner, input, ROOT_FD, true, false)).toBe(ROOT_FD)
expect(page.file(self, ROOT_FD)).toBe(page.file(self, input))
words[PROC_BASE + self * P.WORDS + P.Fds + ROOT_FD]! |= FD_PREOPEN

const fresh = copyOf(tablesOf(world))
beforeEach(() => {
  restore(tablesOf(world), fresh)
  step = undefined
})

const REQUEST: StartRequest = {
  path: "bin/é",
  argv: ["é", "", "two words"],
  env: { A: "1", B: "" },
  cwd: "/home/ü",
  uid: 1000,
  gid: 100,
  descriptors: [input, output, NONE],
  gateway: 77,
}
const start = (more: Partial<StartRequest> = {}): number =>
  startFor(page, self, packStart({ ...REQUEST, ...more }))
/** The process of a Worker that takes the next one from the queue. */
function take(): number {
  const slot = jobs.nextJob()
  jobs.finishJob(slot)
  return slot
}
function begin(more: Partial<StartRequest> = {}): { app: number; slot: number } {
  jobs.begin()
  const app = start(more)
  expect(app).toBeGreaterThan(0)
  return { app, slot: take() }
}
const wakes = (): number => page.proc(self, P.Wake)
const isOver = (slot: number): boolean =>
  [ProcState.Zombie, ProcState.Free].includes(page.proc(slot, P.State))
const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString()

/** What a program finds in its row. */
const factsIn = (slot: number): readonly number[] =>
  [P.Parent, P.Group, P.Session, P.Uid, P.Gid, P.Terminal, P.Gateway, P.Job].map((field) =>
    page.proc(slot, field),
  )
testSteps("nobody finds a program that has only a part of what its start gives it", () => {
  const isUsed = (slot: number): boolean => page.proc(slot, P.State) !== ProcState.Free
  const slots = Array.from({ length: at.processes }, (_, slot) => slot)
  const before = new Set(slots.filter(isUsed))
  const seen = new Set<string>()
  const look = (): void => {
    // Whoever has the lock is in the middle of a change that nobody else can see.
    if (world.lockHolder !== 0) return
    const found = slots.filter((slot) => isUsed(slot) && !before.has(slot))
    seen.add(found.map((slot) => factsIn(slot).join(" ")).join(", "))
  }
  look()
  step = look
  const pid = start()
  step = undefined
  expect(pid).toBeGreaterThan(0)
  expect(Array.from(seen)).toEqual(["", factsIn(page.find(pid)).join(" ")])
})
test("a start gives the program all that it finds", () => {
  const pid = start()
  expect(pid).toBeGreaterThan(0)
  const slot = page.find(pid)
  expect(factsIn(slot)).toEqual([self, pid, pid, 1000, 100, 0, 77, Job.Begin])
  expect(page.proc(slot, P.State)).toBe(ProcState.Ready)
  expect([0, 1, 2, ROOT_FD].map((fd) => page.file(slot, fd))).toEqual(
    [input, output, NONE, ROOT_FD].map((fd) => page.file(self, fd)),
  )
  expect(page.fdWord(slot, ROOT_FD) & FD_PREOPEN).toBe(FD_PREOPEN)
  expect(page.fdHigh(slot)).toBe(ROOT_FD + 1)
  expect(appCount(page, pid)).toBe(1)
  const { block, bytes } = page.takeJob(slot)
  const { cwd, request } = unpackStart(page.data(block, bytes))
  const { executable, argv, environ } = request
  expect([cwd, executable].map((bytes) => text(Buffer.from(bytes, "latin1")))).toEqual([
    "/home/ü",
    "bin/é",
  ])
  expect([text(argv.bytes), argv.count]).toEqual(["é\0\0two words\0", 3])
  expect([text(environ.bytes), environ.count]).toEqual(["A=1\0B=\0", 2])
  expect(broken(world)).toEqual([])
})

/** With a request that fills so many blocks to the last byte, and `more` bytes. */
function startWith(blocks: number, more = 0): number {
  const empty = packStart({ ...REQUEST, argv: [""] }).length - START_BYTES
  return start({ argv: ["x".repeat(blocks * BLOCK_BYTES - empty + more)] })
}
function fillProcesses(): number {
  for (let count = 0; count <= at.processes; count++) {
    const pid = start()
    if (pid > 0) continue
    expect(page.procHigh).toBe(at.processes)
    for (let slot = 0; slot < at.processes; slot++)
      expect(page.proc(slot, P.State)).not.toBe(ProcState.Free)
    return pid
  }
  throw new Error("more processes than slots")
}
test.each<[string, () => number, number]>([
  [
    "a descriptor that the page doesn't have",
    () => start({ descriptors: [99, NONE, NONE] }),
    Errno.BADF,
  ],
  ["a terminal that nobody has made", () => start({ terminal: 2 }), Errno.NOTTY],
  [
    "a request without a program",
    () => startFor(page, self, new Uint8Array(START_BYTES)),
    Errno.INVAL,
  ],
  ["no row for another process", fillProcesses, Errno.AGAIN],
  [
    "the system is over",
    () => {
      words[G.Over] = 1
      return start()
    },
    Errno.AGAIN,
  ],
  ["arguments that nothing has room for", () => startWith(2 * at.blocks), Errno.NOMEM],
  [
    "arguments that nothing has room for, while no row is free either",
    () => {
      expect(fillProcesses()).toBe(-Errno.AGAIN)
      return startWith(2 * at.blocks)
    },
    Errno.NOMEM,
  ],
  [
    "arguments that have to wait until others have given their blocks back",
    () => {
      // It fits exactly. Otherwise there would be room for the next one.
      if (words[G.Blocks] === 0) expect(startWith(at.blocks)).toBeGreaterThan(0)
      expect(words[G.Blocks]).toBe(at.blocks)
      return startWith(1)
    },
    Errno.AGAIN,
  ],
  ["arguments of one byte too much", () => startWith(at.blocks, 1), Errno.NOMEM],
])("no start: %s", (_, work, errno) => {
  expect(work()).toBe(-errno)
  expect(broken(world)).toEqual([])
  const before = copyOf(tablesOf(world))
  expect(work()).toBe(-errno)
  expect(differences(before, tablesOf(world), true)).toEqual([])
})

test("a tree has all that its first process starts, wherever that goes and whoever ends first", () => {
  const { app, slot } = begin()
  const child = processes.fork(slot)
  world.by.call(taskOf(child), "setsid")
  const grandchild = processes.fork(child)
  const stranger = begin()
  expect(appCount(page, app)).toBe(3)
  processes.end(slot, exited(0))
  processes.end(child, exited(0))
  expect(appCount(page, app)).toBe(1)
  expect(endApp(page, app, Signal.KILL)).toBe(0)
  expect(page.proc(grandchild, P.Kill)).toBe(Signal.KILL)
  expect(page.proc(stranger.slot, P.Kill)).toBe(0)
  expect(broken(world)).toEqual([])
})
test("one that is being killed has no more children, and one that got another signal still can", () => {
  const { app, slot } = begin()
  expect(world.by.call(taskOf(slot), "signal", Signal.TERM, SignalMode.HANDLE)).toBe(0)
  expect(endApp(page, app, Signal.TERM)).toBe(0)
  expect(processes.tryFork(slot)).toBeGreaterThan(0)
  expect(endApp(page, app, Signal.KILL)).toBe(0)
  expect(processes.tryFork(slot)).toBe(-Errno.AGAIN)
  expect(appCount(page, app)).toBe(2)
})
test("a signal that nobody has is refused, and hits nobody", () => {
  const { app, slot } = begin()
  for (const signal of [-1, 32, 33, 64]) expect(endApp(page, app, signal)).toBe(-Errno.INVAL)
  const home = page.proc(slot, P.Home)
  const signals = [page.proc(slot, P.Kill), page.proc(slot, P.Pending), page.proc(home, P.Shared)]
  expect(signals).toEqual([0, 0, 0])
  expect(endApp(page, app, 0)).toBe(0)
})
test("a start asks for another Worker only when none is free", () => {
  const demand = words[G.Demand]!
  expect(start()).toBeGreaterThan(0)
  expect(words[G.Demand]).toBe(demand + 1)
  jobs.begin()
  expect(start()).toBeGreaterThan(0)
  expect(words[G.Demand]).toBe(demand + 1)
})
test("a command that no Worker has taken yet can be killed", () => {
  const app = start()
  expect(endApp(page, app, Signal.KILL)).toBe(0)
  expect(page.proc(page.find(app), P.Kill)).toBe(Signal.KILL)
})
test("the page is woken when the last one ends, also when that is nobody's child", () => {
  const { app, slot } = begin()
  const child = processes.fork(slot)
  processes.end(slot, exited(3))
  expect(pageProcesses.collect(self, app)).toBe(exited(3))
  const before = wakes()
  expect(appCount(page, app)).toBe(1)
  processes.end(child, exited(0))
  expect(isOver(child)).toBe(true)
  expect(wakes()).toBe(before + 1)
  expect(appCount(page, app)).toBe(0)
  expect(endApp(page, app, 0)).toBe(-Errno.SRCH)
  expect(broken(world)).toEqual([])
})
test("nobody gets the number of a tree that still has somebody", () => {
  const { app, slot } = begin()
  const child = processes.fork(slot)
  world.by.call(taskOf(child), "setsid")
  processes.end(slot, exited(0))
  expect(pageProcesses.collect(self, app)).toBe(exited(0))
  expect(page.find(app)).toBe(NONE)
  // As after four million processes.
  words[G.PidsAgain] = 1
  words[G.NextPid] = app
  expect(start()).not.toBe(app)
  processes.end(child, exited(0))
  words[G.NextPid] = app
  expect(start()).toBe(app)
  expect(appCount(page, app)).toBe(1)
})

/** What `work` does to the tables when it is cut short at its step `n`, by a throw or by the end of its Worker. */
class Cut extends Error {}
function cutAt(kernel: World["kernel"], n: number, work: () => unknown): boolean {
  let steps = 0
  let isCut = false
  step = () => {
    if (steps++ !== n) return
    isCut = true
    throw new Cut()
  }
  try {
    work()
    return false
  } catch (error) {
    if (!isCut) throw error
    return true
  } finally {
    step = undefined
    // A throw right after the lock was taken can leave it so, and the next call of the same Worker finishes the job.
    appCount(kernel, NONE)
  }
}
const COUNTED: Record<string, () => () => unknown> = {
  "a start": () => () => start(),
  "a fork": () => {
    const { slot } = begin()
    return () => processes.tryFork(slot)
  },
  "the end of one of two": () => {
    const { slot } = begin()
    processes.fork(slot)
    return () => processes.end(slot, exited(0))
  },
  "the end of the last": () => {
    const { slot } = begin()
    return () => processes.end(slot, exited(0))
  },
  "the kill of a tree": () => {
    const { app, slot } = begin()
    processes.fork(slot)
    return () => endApp(page, app, Signal.KILL)
  },
}
testSteps.each(Object.entries(COUNTED))(
  "cut short at any step, %s leaves right counts",
  (name, make) => {
    const kernel = name === "a start" || name === "the kill of a tree" ? page : worker
    let n = 0
    for (let isCut = true; isCut; n++) {
      restore(tablesOf(world), fresh)
      isCut = cutAt(kernel, n, make())
      expect([n, broken(world)]).toEqual([n, []])
    }
    expect(n).toBeGreaterThan(5)
  },
)
test("a Worker that ends takes its processes out of their trees", async () => {
  const { app, slot } = begin()
  processes.fork(slot)
  /** Nobody gets the row of a process while the Worker that ran it may still write there. */
  const held = (): number =>
    Array.from({ length: at.processes }, (_, row) => page.proc(row, P.HeldBy)).filter(
      (holder) => holder === RUNNER + 1,
    ).length
  const [before, deaths] = [wakes(), words[G.Deaths]!]
  page.condemn(RUNNER)
  expect([held(), words[G.Deaths]]).toEqual([2, deaths])
  expect(appCount(page, app)).toBe(0)
  expect(wakes()).toBeGreaterThan(before)
  await other.recover(RUNNER)
  expect([held(), words[G.Deaths]]).toEqual([0, deaths + 1])
  expect(auditKernel(page)).toEqual([])
})

test("why a program never began is in its status, and its parent sees the code of a shell", () => {
  for (const errno of [Errno.ACCES, Errno.NOENT, Errno.NOTDIR]) {
    const status = notStarted(errno)
    expect(status).toBeGreaterThan(0)
    expect(startErrnoOf(status)).toBe(errno)
    expect([codeOf(status), valueOf(status)]).toEqual([ChildCode.EXITED, 126])
  }
  for (const status of [0, exited(126), exited(255), Signal.KILL, 0xffff])
    expect(startErrnoOf(status)).toBe(0)
})
