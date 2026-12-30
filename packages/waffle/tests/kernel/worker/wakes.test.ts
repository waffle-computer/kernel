import { afterAll, expect, test } from "bun:test"
import { ChildNews, Futex, NONE, P, Signal } from "../../../kernel/tables/layout.ts"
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
