/** How long programs have run, as the tables count it when processes end and are collected. */
import { expect, test } from "bun:test"
import { Kernel, WaitFor } from "../combined/kernel/kernel.ts"
import { CPU_CARRY, G, P } from "../combined/kernel/layout.ts"
import { kernelLayout, newMemory } from "../combined/kernel/memory.ts"

const WORKER = 1
function machine(): { readonly kernel: Kernel; readonly parent: number } {
  const at = kernelLayout({ pages: 64 })
  const kernel = new Kernel(newMemory(at), at, WORKER)
  return { kernel, parent: kernel.createHost(WORKER) }
}
const out = new Int32Array(2)
function endAfter(kernel: Kernel, slot: number, units: number): void {
  kernel.setTime(slot, units)
  kernel.end(slot, 0)
}

test("the time of a child goes to its parent when it is collected, with that of its own children", () => {
  const { kernel, parent } = machine()
  const child = kernel.fork(parent)
  const grandchild = kernel.fork(child)
  endAfter(kernel, grandchild, 300)
  expect(kernel.proc(child, P.CpuChildren)).toBe(0)
  expect(kernel.wait(child, WaitFor.Any, 0, false, out)).toBe(0)
  expect(kernel.proc(child, P.CpuChildren)).toBe(300)
  endAfter(kernel, child, 40)
  // Looking without collecting changes nothing.
  expect(kernel.wait(parent, WaitFor.Any, 0, false, out, true)).toBe(0)
  expect(kernel.proc(parent, P.CpuChildren)).toBe(0)
  expect(kernel.timeOfGone).toBe(300)
  expect(kernel.wait(parent, WaitFor.Any, 0, false, out)).toBe(0)
  expect(kernel.proc(parent, P.CpuChildren)).toBe(340)
  expect(kernel.timeOfGone).toBe(340)
})
test("the machine counts processes that nobody collects", () => {
  const { kernel, parent } = machine()
  const child = kernel.fork(parent)
  const orphan = kernel.fork(child)
  endAfter(kernel, child, 5)
  endAfter(kernel, orphan, 7)
  expect(kernel.timeOfGone).toBe(7)
  expect(kernel.wait(parent, WaitFor.Any, 0, false, out)).toBe(0)
  expect(kernel.timeOfGone).toBe(12)
})
test("the sum of the machine goes on after a word is full", () => {
  const { kernel, parent } = machine()
  kernel.words[G.CpuGone] = CPU_CARRY - 1
  const child = kernel.fork(parent)
  endAfter(kernel, child, 3)
  kernel.wait(parent, WaitFor.Any, 0, false, out)
  expect(kernel.timeOfGone).toBe(CPU_CARRY + 2)
})
test("a new process begins at zero in a row that somebody had", () => {
  const { kernel, parent } = machine()
  const first = kernel.fork(parent)
  endAfter(kernel, first, 9)
  kernel.wait(parent, WaitFor.Any, 0, false, out)
  const second = kernel.fork(parent)
  expect(second).toBe(first)
  expect(kernel.timeOf(second, true)).toBe(0)
})
