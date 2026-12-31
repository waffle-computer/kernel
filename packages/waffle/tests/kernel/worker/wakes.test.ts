import { afterAll, expect, test } from "bun:test"
import { RebootCommand } from "../../../core/control/boot-types.ts"
import { Over } from "../../../kernel/tables/apps.ts"
import {
  BLOCK_BASE,
  BLOCK_BYTES,
  ChildNews,
  exited,
  Futex,
  G,
  NONE,
  P,
  Signal,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("only the chosen process hears the page and neither waits for the disk", () => {
  const { kernel, tasks, wakes } = makeWorld()
  const first = tasks[0]!.slot
  const second = tasks[1]!.slot
  const words = () => [kernel.proc(first, P.Wake), kernel.proc(second, P.Wake)] as const
  const [one, two] = words()
  wakes.wakeProcess(second)
  expect(words()).toEqual([one, two + 1])
  wakes.diskAnswered()
  expect(words()).toEqual([one, two + 1])
})

test("a repeated wake belongs to one wait", () => {
  const { kernel, seat, wakes } = makeWorld()
  const { slot } = seat.proc
  wakes.wakeAgain(slot)
  expect(kernel.proc(slot, P.Futex)).toBe(Futex.Woken)
  expect(wakes.endWaitAt(slot)).toBe(true)
  expect(kernel.proc(slot, P.Futex)).toBe(Futex.None)
})

test("only the thread that holds its siblings can release them", () => {
  const { kernel, seat, programs, processes } = makeWorld()
  const { slot } = seat.proc
  const other = kernel.threadOf(slot, programs.spawnThread(slot, 7, 24))
  expect(processes.holdThreads(slot)).toBe(true)
  expect(processes.holdThreads(other)).toBe(false)
  processes.releaseThreads(other)
  expect(processes.holdThreads(other)).toBe(false)
  const before = kernel.proc(slot, P.Wake)
  processes.stoodStill(other)
  expect(kernel.proc(slot, P.Wake)).toBeGreaterThan(before)
  processes.releaseThreads(slot)
  expect(processes.holdThreads(other)).toBe(true)
  processes.releaseThreads(other)
})

test("the parent hears the stop when the last thread stands still and can detach the child", () => {
  const { kernel, seat, programs, processes, signals } = makeWorld()
  const child = processes.fork(seat.proc.slot)
  programs.setRunning(child, true)
  signals.kill(kernel.proc(child, P.Pid), Signal.STOP)
  expect(kernel.proc(child, P.News)).toBe(ChildNews.STOPPING)
  programs.setRunning(child, false)
  processes.stoodStill(child)
  expect(kernel.proc(child, P.News)).toBe(ChildNews.STOPPED)
  expect(kernel.proc(child, P.Parent)).toBe(seat.proc.slot)
  processes.forgetChild(child)
  expect(kernel.proc(child, P.Parent)).toBe(NONE)
})

test("a job releases its full range and leaves its neighbour alone", () => {
  const { jobs, seat, words } = makeWorld()
  const { slot } = seat.proc
  const before = words[G.Blocks]!
  const bytes = BLOCK_BYTES + 1
  const first = jobs.reserve(slot, bytes)
  const next = jobs.reserve(slot, 1)
  expect(words[G.Blocks]).toBe(before + 3)
  jobs.releaseBlocks(first, bytes)
  expect(words[G.Blocks]).toBe(before + 1)
  expect(words[BLOCK_BASE + next]).toBe(slot + 1)
  jobs.releaseBlocks(next, 1)
  expect(words[G.Blocks]).toBe(before)
})

test("a resting Worker retires only at the recorded stamp", () => {
  const { jobs, words } = makeWorld()
  const resting = 20
  const stamp = 5
  const at = WORKER_BASE + resting * W.WORDS
  words[at + W.State] = WorkerState.Idle
  words[at + W.Used] = stamp
  expect(jobs.retire(resting, stamp - 1)).toBe(false)
  expect(words[at + W.State]).toBe(WorkerState.Idle)
  expect(jobs.retire(resting, stamp)).toBe(true)
  expect(words[at + W.State]).toBe(WorkerState.Dead)
})

test("dismissing the Workers wakes a waiting program", () => {
  const { jobs, seat, kernel } = makeWorld()
  const { slot } = seat.proc
  const before = kernel.proc(slot, P.Wake)
  jobs.dismissAll()
  expect(kernel.proc(slot, P.Wake)).toBeGreaterThan(before)
})

test("a restarted system keeps its reason if the page later stops it", () => {
  const { words, programs, processes, seat } = makeWorld()
  programs.beFirst(seat.proc.slot)
  expect(processes.reboot(RebootCommand.AUTOBOOT)).toBe(0)
  expect(words[G.Over]).toBe(Over.RESTART)
  processes.forceStop()
  expect(words[G.Over]).toBe(Over.RESTART)
})

test("ending all programs reaches the child without declaring a shutdown", () => {
  const { words, kernel, processes, seat } = makeWorld()
  const child = processes.fork(seat.proc.slot)
  processes.endEverybody()
  expect(kernel.proc(child, P.Kill)).toBe(Signal.KILL)
  expect(words[G.Over]).toBe(Over.NO)
})

test("a new child leaves its exit status and is collected once", () => {
  const { kernel, processes, seat } = makeWorld()
  const { slot } = seat.proc
  const child = processes.trySpawn(slot, { beginsSession: true })
  expect(child).toBeGreaterThanOrEqual(0)
  const pid = kernel.proc(child, P.Pid)
  expect(kernel.proc(child, P.Session)).toBe(pid)
  processes.end(child, exited(9))
  expect(processes.collect(slot, pid)).toBe(exited(9))
  expect(kernel.find(pid)).toBe(NONE)
})

test("a pipe keeps its reader when the writer closes", () => {
  const { kernel, processes, seat } = makeWorld()
  const { slot } = seat.proc
  const pairs = processes.pipes(slot, 1)
  if (typeof pairs === "number") throw new Error(`no pipe: ${pairs}`)
  const [read, write] = pairs[0]!
  const file = kernel.file(slot, read)
  expect(file).toBeGreaterThanOrEqual(0)
  processes.close(slot, write)
  expect(kernel.file(slot, write)).toBe(NONE)
  expect(kernel.file(slot, read)).toBe(file)
  processes.close(slot, read)
})
