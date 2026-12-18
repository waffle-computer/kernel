import { expect, test } from "bun:test"
import { join } from "node:path"
import {
  lengthFollowingViewFindings,
  lengthFollowingViewMessage,
  lengthFollowingViews,
  staleFixedBuffers,
} from "../tooling/quality-probes/length-following-views.js"

const root = join(import.meta.dir, "..")
const found = (source: string) => lengthFollowingViews("browser/seed.ts", source).length

test("current source has no view that follows a growable buffer's length", () => {
  const findings = lengthFollowingViewFindings(root)
  expect(findings, lengthFollowingViewMessage(findings)).toEqual([])
  expect(staleFixedBuffers(root)).toEqual([])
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

test("a file with a growable buffer of its own names every view's length", () => {
  const grows = "sharedArrayBufferGrow(this.buffer, 64);"
  expect(found(`${grows} new Int32ArrayConstructor(this.buffer, 8)`)).toBe(1)
  expect(found(`${grows} new Int32ArrayConstructor(attached.buffer)`)).toBe(1)
  expect(found(`${grows} new Int32ArrayConstructor(this.buffer, 8, 4)`)).toBe(0)
  expect(found("new Int32ArrayConstructor(this.buffer, 8)")).toBe(0)
})
