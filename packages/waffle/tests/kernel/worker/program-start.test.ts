import { afterAll, expect, spyOn, test } from "bun:test"
import { INIT_PID } from "../../../kernel/tables/apps.ts"
import { NEXT, START } from "../core/relatives.ts"
import { Errno, Job, P } from "../../../kernel/tables/layout.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { keepProgram, makeWorld, OTHER, runsFile } from "../world.ts"

await chooseForFile(afterAll)

test("the selected program names its script separately from its executable", () => {
  const { programs, kernel, tasks } = makeWorld()
  const { slot } = tasks[1]!
  const previous = kernel.commands.of(tasks[0]!.slot)
  const args = "sh\0script\0"
  const path = "/bin/sh"
  programs.runs(slot, { path, name: "/open/script", args: new TextEncoder().encode(args) })
  const command = kernel.commands.of(slot)
  expect([command.path, command.name, command.args]).toEqual([path, "script", args])
  expect(kernel.commands.of(tasks[0]!.slot)).toEqual(previous)
})

test("only the intended thread changes its running state", () => {
  const { programs, kernel, tasks } = makeWorld()
  const first = tasks[0]!.slot
  const second = tasks[1]!.slot
  const before = kernel.proc(first, P.Active)
  programs.setRunning(second, true)
  expect(kernel.proc(second, P.Active)).toBe(1)
  expect(kernel.proc(first, P.Active)).toBe(before)
  programs.setRunning(second, false)
  expect(kernel.proc(second, P.Active)).toBe(0)
})

test("only one process can become the first process", () => {
  const { programs, kernel, tasks } = makeWorld()
  const { slot } = tasks[1]!
  expect(programs.beFirst(slot)).toBe(0)
  for (const field of [P.Pid, P.Group, P.Session]) expect(kernel.proc(slot, field)).toBe(INIT_PID)
  expect(programs.tryBeFirst(tasks[0]!.slot)).toBe(-Errno.EXIST)
})

test("a new program advances exec and closes the file held by the process", () => {
  const world = makeWorld()
  const { programs, kernel, seat } = world
  const { slot } = seat.proc
  const before = kernel.proc(slot, P.Executed)
  runsFile(world, slot)
  expect(kernel.proc(slot, P.Program)).toBeGreaterThan(0)
  programs.prepareExec(slot)
  expect(kernel.proc(slot, P.Executed)).toBe(before + 1)
  programs.closeProgram(slot)
  expect(kernel.proc(slot, P.Program)).toBe(0)
})

test("a replacement keeps its command and requested Worker together", () => {
  const { programs, kernel, seat } = makeWorld()
  const { slot } = seat.proc
  programs.replace(slot, START, NEXT, OTHER)
  expect(kernel.commands.of(slot).path).toBe(NEXT.path)
  expect(kernel.proc(slot, P.After)).toBe(Job.Exec)
  expect(kernel.proc(slot, P.AfterIn)).toBe(OTHER + 1)
})

test("a new thread receives the program and argument in its own row", () => {
  const { programs, kernel, seat } = makeWorld()
  const { slot } = seat.proc
  const module = 7
  const argument = 24
  const id = programs.spawnThread(slot, module, argument)
  expect(id).toBeGreaterThan(0)
  const thread = kernel.threadOf(slot, id)
  expect(thread).toBeGreaterThanOrEqual(0)
  expect(thread).not.toBe(slot)
  expect(kernel.proc(thread, P.Home)).toBe(slot)
  expect(kernel.takeJob(thread)).toMatchObject({ kind: Job.Thread, module, value: argument })
})

function expectUnfinished(action: () => void, message: string): void {
  try {
    action()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe(message)
    return
  }
  throw new Error("the unfinished operation succeeded")
}

test("releasing a kept program frees the calling thread’s file", () => {
  const world = makeWorld()
  const { kernel, programs, tasks } = world
  const first = tasks[0]!.slot
  const other = tasks[1]!.slot
  expect(keepProgram(world, first)).toBe(0)
  expect(keepProgram(world, other)).toBe(0)
  const held = kernel.proc(other, P.Uses)
  expect(held).toBeGreaterThan(0)
  expect(kernel.proc(first, P.Uses)).toBeGreaterThan(0)
  programs.releaseFiles(first)
  expect(kernel.proc(first, P.Uses)).toBe(0)
  expect(kernel.proc(other, P.Uses)).toBe(held)
  programs.releaseFiles(other)
  expect(kernel.proc(other, P.Uses)).toBe(0)
})

const inRust = test.skipIf(!isInRust())
inRust("an unanswered exec cannot change the process on another host", () => {
  const { programs, kernel, seat } = makeWorld()
  const { slot } = seat.proc
  const before = kernel.proc(slot, P.Executed)
  const refused = spyOn(kernel.core!, "prepareExec").mockReturnValueOnce(undefined)
  try {
    expectUnfinished(() => programs.prepareExec(slot), "the host left exec unfinished")
    expect(kernel.proc(slot, P.Executed)).toBe(before)
  } finally {
    refused.mockRestore()
  }
})

inRust("a missing answer while closing the program fails the fixture", () => {
  const { programs, kernel, seat } = makeWorld()
  const refused = spyOn(kernel.core!, "closeProgram").mockReturnValueOnce(undefined)
  try {
    expectUnfinished(
      () => programs.closeProgram(seat.proc.slot),
      "the host did not close the program",
    )
  } finally {
    refused.mockRestore()
  }
})
