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

test("every WebAssembly.Memory outside an approved file is flagged, whatever its descriptor", () => {
  const construction = (source: string) =>
    unaccountedSharedConstruction("browser/memory.ts", source)
  for (const source of [
    "new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })",
    "new WebAssembly.Memory({ ...descriptor })",
    "new WebAssembly.Memory({ initial: 1, ...options })",
    "new WebAssembly.Memory({ initial: pages({ minimum: 1 }), maximum: 2, shared: true })",
    "new WebAssembly.Memory(descriptor)",
    // Private and uncharged: a bounded page that counts private memory would miss it.
    "new WebAssembly.Memory({ initial: 1, maximum: 2 })",
  ])
    expect(construction(source), source).toBe(true)
  const charged = "new WebAssembly.Memory({ initial: 1, maximum: 2 })"
  expect(unaccountedSharedConstruction("interrupt/wafflify.ts", charged)).toBe(false)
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
