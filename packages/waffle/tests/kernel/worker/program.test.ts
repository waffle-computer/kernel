import { afterAll, expect, spyOn, test } from "bun:test"
import { forkChild, tryCreateHost } from "../processes.ts"
import { Errno, Kept, P, ProcState } from "../../../kernel/tables/layout.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"
import { Program } from "../compare/program.ts"
import { fillProcessRows } from "../compare/case.ts"

await chooseForFile(afterAll)

function failsWith(work: () => unknown, message: string): void {
  try {
    work()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe(message)
    return
  }
  throw new Error("the host request unexpectedly succeeded")
}

const inRust = test.skipIf(!isInRust())
inRust("a fork refused by the selected host creates no child", () => {
  const program = new Program(makeWorld(), false)
  const { kernel } = program
  const high = kernel.procHigh
  const refused = spyOn(kernel.core!, "fork").mockReturnValueOnce(undefined)
  try {
    failsWith(() => program.fork(), "the core left a fork unfinished")
    expect(program.children).toHaveLength(0)
    expect(kernel.procHigh).toBe(high)
  } finally {
    refused.mockRestore()
  }
})

inRust("an exit refused by the selected host leaves the program running", () => {
  const program = new Program(makeWorld(), false)
  const { kernel, task } = program
  const refused = spyOn(kernel.core!, "end").mockReturnValueOnce(undefined)
  try {
    failsWith(() => program.end(task.slot, 0), "the core left an exit unfinished")
    expect(kernel.proc(task.slot, P.State)).toBe(ProcState.Running)
    expect(kernel.proc(task.slot, P.Pid)).toBe(task.pid)
  } finally {
    refused.mockRestore()
  }
})

inRust("a failed fork or an unchanged parent cannot become a child fixture", () => {
  const { kernel, seat } = makeWorld()
  const { slot } = seat.proc
  const refused = spyOn(kernel.core!, "fork")
    .mockReturnValueOnce(-Errno.AGAIN)
    .mockReturnValueOnce(slot)
  try {
    failsWith(() => forkChild(kernel, slot), `no child: ${-Errno.AGAIN}`)
    failsWith(() => forkChild(kernel, slot), `no child of ${slot} at slot ${slot}`)
  } finally {
    refused.mockRestore()
  }
})

test("a real child leaves the running state when its program ends", () => {
  const program = new Program(makeWorld(), false)
  const { kernel, task } = program
  const child = program.fork()
  if (typeof child === "number") throw new Error(`no child: ${child}`)
  expect(kernel.proc(child.slot, P.Parent)).toBe(task.home)
  expect(kernel.proc(child.slot, P.State)).toBe(ProcState.Running)
  program.end(child.slot, 0)
  expect(kernel.proc(child.slot, P.State)).not.toBe(ProcState.Running)
})

inRust("a premature EAGAIN does not count as filling the process table", () => {
  const program = new Program(makeWorld(), false)
  const firstFree = program.kernel.procHigh
  const refused = spyOn(program.kernel.core!, "fork").mockReturnValueOnce(-Errno.AGAIN)
  try {
    failsWith(
      () => fillProcessRows(program),
      `fork stopped with an unused process slot: ${firstFree}`,
    )
    expect(program.children).toHaveLength(0)
  } finally {
    refused.mockRestore()
  }
})

test("a full process table leaves only the rows reserved for the page", () => {
  const program = new Program(makeWorld(), false)
  const { kernel } = program
  const firstReserved = kernel.at.processes - Kept.Procs
  const free = firstReserved - kernel.procHigh
  expect(free).toBeGreaterThan(0)
  fillProcessRows(program)
  expect(program.children).toHaveLength(free)
  expect(new Set(program.children.map((child) => child.pid)).size).toBe(free)
  expect(kernel.procHigh).toBe(firstReserved)
  for (let slot = firstReserved; slot < kernel.at.processes; slot++) {
    expect(tryCreateHost(kernel)).toBe(slot)
    expect(kernel.proc(slot, P.IsPage)).toBe(1)
  }
  expect(tryCreateHost(kernel)).toBe(-Errno.AGAIN)
})
