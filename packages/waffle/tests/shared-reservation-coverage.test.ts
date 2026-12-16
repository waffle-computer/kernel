import { expect, test } from "bun:test"
import { join } from "node:path"
import {
  sharedReservationFindings,
  staleSharedApprovals,
  unaccountedSharedConstruction,
  unaccountedSharedMessage,
} from "../tooling/shared-reservations.js"

const root = join(import.meta.dir, "..")

test("shared constructor coverage rejects an unclassified allocation and classifies current source", () => {
  expect(
    unaccountedSharedConstruction(
      "browser/unfunded.ts",
      "new SharedArrayBuffer(0, { maxByteLength: 16777216 })",
    ),
  ).toBe(true)
  expect(sharedReservationFindings(root)).toEqual([])
})

test("a WebAssembly.Memory is shared memory when its descriptor says so or cannot be read", () => {
  const construction = (source: string) =>
    unaccountedSharedConstruction("browser/memory.ts", source)
  expect(construction("new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })")).toBe(
    true,
  )
  expect(
    construction("new WebAssembly.Memory({\n  initial: 1,\n  maximum: 2,\n  shared,\n})"),
  ).toBe(true)
  expect(construction("new WebAssembly.Memory(descriptor)")).toBe(true)
  expect(construction("new WebAssembly.Memory({ initial: 1, maximum: 2 })")).toBe(false)
})

test("every approved native construction site still exists", () => {
  expect(staleSharedApprovals(root)).toEqual([])
})

test("the guard's failure names the file and both ledger paths", () => {
  const message = unaccountedSharedMessage(["browser/unfunded.ts"])
  expect(message).toContain("browser/unfunded.ts")
  expect(message).toContain("allocateSharedControl(bytes)")
  expect(message).toContain("RuntimeReservations.buffer(label, shape)")
  expect(message).toContain("Do not pack new state into an existing buffer's layout")
})
