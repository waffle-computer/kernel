/** What the page still hears of a program whose number another one has got. A test plays the programs. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import type { Program, StartPlan } from "../../../kernel/page/own/process.ts"
import { Signal } from "../../../proc/types.ts"
import { G, NONE, P, ProcState } from "../../../kernel/tables/layout.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { comparisonKernel, endProcess, forkProcess, setProcessWord } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { openPage } from "./api/streams/page-process.ts"
import { workerOn } from "./beside.ts"

await chooseForFile(afterAll)

const [WORKER, HOLDER] = [6, 7]
const [OLD, NEW] = [3, 4]
const signal = new AbortController().signal
const PLAN: StartPlan = {
  path: "/bin/none",
  argv: ["none"],
  env: {},
  cwd: "/",
  descriptors: [NONE, NONE, NONE],
}
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function world() {
  const page = await openPage()
  cleanups.push(() => page.stop())
  const { kernel, process, core } = page
  const other = workerOn(kernel.memory, kernel.at, WORKER, []).kernel
  const runs = (slot: number): number => {
    setProcessWord(kernel, slot, P.Worker, WORKER)
    setProcessWord(kernel, slot, P.State, ProcState.Running)
    return slot
  }
  const start = async (): Promise<Program> => {
    const program = (await process.start(PLAN, signal))!
    runs(kernel.find(program.pid))
    return program
  }
  /** The next process gets this number, if the core finds that nobody has it. */
  const comesAgain = (pid: number): void => {
    Atomics.store(kernel.words, G.PidsAgain, 1)
    Atomics.store(kernel.words, G.NextPid, pid)
  }
  const end = (pid: number, status: number): void => endProcess(other, kernel.find(pid), status)
  /** One whose first process the page has collected. All others have ended too, and the page has not heard of that. */
  const gone = async (): Promise<Program> => {
    const program = await start()
    const child = runs(forkProcess(other, kernel.find(program.pid)))
    end(program.pid, OLD)
    expect(await program.over).toBe(OLD)
    endProcess(other, child, 0)
    return program
  }
  return {
    comesAgain,
    end,
    fork: (pid: number) => runs(forkProcess(other, kernel.find(pid))),
    gone,
    isKilled: (pid: number) => kernel.isEnding(kernel.find(pid)),
    kernel,
    process,
    start,
    /** Runs `act` once, in the first step after the one in which the core was asked for an ended process. */
    onceCollected: (act: () => void) => afterFirst(core?.ready ?? comparisonKernel(kernel), act),
  }
}
type Waits = Record<"wait", (...given: never[]) => unknown>
function afterFirst(core: Waits, act: () => void): void {
  const wait = core.wait.bind(core)
  const spied = spyOn(core, "wait").mockImplementationOnce((...given) => {
    const answer = wait(...given)
    queueMicrotask(act)
    return answer
  })
  cleanups.push(() => spied.mockRestore())
}
/** Both are over, and each has its own status. */
async function endBoth(old: Program, next: Program, end: (pid: number, status: number) => void) {
  await old.left
  end(next.pid, NEW)
  expect(await Promise.all([old.over, next.over])).toEqual([OLD, NEW])
  await next.left
}

test("a program that is gone is left before the next one with its number is there", async () => {
  const { comesAgain, end, gone, process } = await world()
  const old = await gone()
  const heard: string[] = []
  void old.left.then(() => heard.push("left"))
  comesAgain(old.pid)
  const next = (await process.start(PLAN, signal))!
  heard.push("started")
  expect(next.pid).toBe(old.pid)
  expect(heard).toEqual(["left", "started"])
  await endBoth(old, next, end)
})

test("the handle of a program that is gone reaches nobody else, and that of the next one does", async () => {
  const { comesAgain, end, gone, isKilled, start } = await world()
  const old = await gone()
  comesAgain(old.pid)
  const next = await start()
  expect(next.pid).toBe(old.pid)
  await old.signal(Signal.SIGTERM)
  await old.endTree(Signal.SIGKILL)
  expect(isKilled(next.pid)).toBe(false)
  await next.signal(Signal.SIGTERM)
  expect(isKilled(next.pid)).toBe(true)
  await endBoth(old, next, end)
})

test("nor does it reach the group of a process that another program has started", async () => {
  const { comesAgain, fork, gone, kernel, start } = await world()
  const beside = await start()
  const old = await gone()
  comesAgain(old.pid)
  const slot = fork(beside.pid)
  expect(kernel.proc(slot, P.Pid)).toBe(old.pid)
  // As `setpgid` does it for each job of a shell.
  setProcessWord(kernel, slot, P.Group, old.pid)
  await old.signal(Signal.SIGTERM)
  await old.endTree(Signal.SIGKILL)
  expect(kernel.isEnding(slot)).toBe(false)
  await old.left
})

test("a start right after the last process was collected gets no status of the old program", async () => {
  const { comesAgain, end, onceCollected, process, start } = await world()
  const old = await start()
  const { promise, resolve } = Promise.withResolvers<Program | undefined>()
  onceCollected(() => {
    comesAgain(old.pid)
    resolve(process.start(PLAN, signal))
  })
  end(old.pid, OLD)
  const next = (await promise)!
  expect(next.pid).toBe(old.pid)
  await endBoth(old, next, end)
})

test("a look and signals that waited for the lock leave the next program alone", async () => {
  const { comesAgain, end, gone, isKilled, kernel, onceCollected, process } = await world()
  const old = await gone()
  const holder = new LockKeeper(kernel, HOLDER)
  const looked = Promise.withResolvers<void>()
  // The page finds nobody to collect, and asks next who is left.
  onceCollected(() => {
    holder.take()
    looked.resolve()
  })
  await looked.promise
  const sent = [old.signal(Signal.SIGTERM), old.endTree(Signal.SIGKILL)]
  comesAgain(old.pid)
  // All of them wait, and the start is the first that gets the lock.
  const next = (await process.start(PLAN, signal, () => holder.drop()))!
  await Promise.all(sent)
  expect(next.pid).toBe(old.pid)
  expect(isKilled(next.pid)).toBe(false)
  await endBoth(old, next, end)
})
