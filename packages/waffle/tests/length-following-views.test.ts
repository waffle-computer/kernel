import { expect, test } from "bun:test"
import { join } from "node:path"
import {
  lengthFollowingViewFindings,
  lengthFollowingViewMessage,
  lengthFollowingViews,
  staleAllowedBuffers,
} from "../tooling/quality-probes/length-following-views.js"

const root = join(import.meta.dir, "..")
const found = (source: string) => lengthFollowingViews("browser/seed.ts", source).length

test("current source has no view that follows a growable buffer's length", () => {
  const findings = lengthFollowingViewFindings(root)
  expect(findings, lengthFollowingViewMessage(findings)).toEqual([])
  expect(staleAllowedBuffers(root)).toEqual([])
})

test("a view over guest memory needs a length, and no memory is converted", () => {
  for (const source of [
    "new Uint8Array(memory.buffer)",
    "new Uint8Array(image.memory.buffer, 8)",
    "new Int32Array(guestMemory.buffer)",
    "new DataViewConstructor(wasmMemoryBuffer(memory()))",
    "memory.toResizableBuffer()",
    'memory["toResizableBuffer"]()',
    "const { toResizableBuffer } = memory",
  ])
    expect(found(source), source).toBe(1)
  for (const source of [
    "new Uint8Array(memory.buffer, ptr, length)",
    "new Uint8Array(out.buffer)",
    "new Uint8Array(length)",
  ])
    expect(found(source), source).toBe(0)
})

test("a view is found when the buffer comes from a variable or a helper", () => {
  for (const source of [
    "const buffer = wasmMemoryBuffer(memory); new Int32ArrayConstructor(buffer)",
    "const buffer = () => reflectApply(memoryBuffer, memory, []); new Int32Array(buffer())",
    "function cells() { return memory.buffer } new Int32Array(cells())",
    "const buffer = memory.buffer; const current = buffer; new DataView(current, 8)",
    "let current; current = image.memory!.buffer; new Uint8Array(current)",
    "new Uint8Array(wasmMemoryBuffer(memory) as SharedArrayBuffer)",
    "const copy = (source: WebAssembly.Memory) => new Uint8Array(source.buffer)",
    "const target = record.memory!; new Uint8Array(target.buffer)",
    "new Uint8Array(this.memory().buffer)",
    // As in a wait that reads the buffer once and hands it to its steps.
    "function wait() { const buffer = wasmMemoryBuffer(memory); load(buffer) } " +
      "function load(buffer: SharedArrayBuffer) { return new Int32Array(buffer) }",
  ])
    expect(found(source), source).toBe(1)
  for (const source of [
    "const buffer = wasmMemoryBuffer(memory); new Int32ArrayConstructor(buffer, address, 1)",
    "const buffer = () => memory.buffer; new Int32Array(buffer(), address, 1)",
    "const buffer = new SharedArrayBuffer(8); new Int32Array(buffer)",
    "const length = memory.buffer.byteLength; new Uint8Array(length)",
  ])
    expect(found(source), source).toBe(0)
})

test("a file with a growable buffer of its own names every view's length", () => {
  const grows = "sharedArrayBufferGrow(this.buffer, 64);"
  expect(found(`${grows} new Int32ArrayConstructor(this.buffer, 8)`)).toBe(1)
  expect(found(`${grows} new Int32ArrayConstructor(attached.buffer)`)).toBe(1)
  expect(found(`${grows} new Int32ArrayConstructor(this.buffer, 8, 4)`)).toBe(0)
  expect(found("new Int32ArrayConstructor(this.buffer, 8)")).toBe(0)
})
