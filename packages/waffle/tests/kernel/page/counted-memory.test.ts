/** The new kernel's shared memory in the page's ledger. */
import { expect, test } from "bun:test"
import { CountedMemory } from "../../../kernel/page/counted-memory.ts"
import {
  bytes,
  declareSharedMemoryPlatform,
  defaultSharedMemoryPlatform,
  type SharedMemoryPlatform,
} from "../../../memory/platform.ts"
import { SharedMemoryAdmissionError, SharedMemoryLedger } from "../../../memory/reservations.ts"
import { kernelLayout, newMemory } from "../core.ts"

const MIB = 2 ** 20
function countedOn(platform: SharedMemoryPlatform = defaultSharedMemoryPlatform) {
  const ledger = new SharedMemoryLedger(platform)
  return { ledger, counted: new CountedMemory(ledger.openRuntime(platform)) }
}
const reserved = (ledger: SharedMemoryLedger): number => ledger.snapshot().reservedBytes

test("tables and what Workers have made count until all of them are gone", () => {
  const { ledger, counted } = countedOn()
  const at = kernelLayout()
  const tables = counted.makeTables(at)
  expect(tables.byteLength).toBe(newMemory(at).byteLength)
  counted.add(256 * MIB)
  expect(reserved(ledger)).toBe(tables.byteLength + 256 * MIB)
  // The runtime is over, but its Workers may still be there.
  counted.endUnused()
  expect(reserved(ledger)).toBe(tables.byteLength + 256 * MIB)
  counted.end()
  expect(reserved(ledger)).toBe(0)
})
test("a page that may not have so much says so before anything is made", () => {
  const at = kernelLayout()
  const counts = { fixedBuffer: true, sharedMemory: true, privateMemory: false }
  const small = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(MIB),
    counts,
  })
  const { ledger, counted } = countedOn(small)
  expect(() => counted.makeTables(at)).toThrow(SharedMemoryAdmissionError)
  expect(reserved(ledger)).toBe(0)
})
test("a runtime that never began leaves nothing, and a second end changes nothing", () => {
  const { ledger, counted } = countedOn()
  counted.endUnused()
  counted.end()
  expect(ledger.snapshot().holders).toEqual([])
  expect(() => counted.makeTables(kernelLayout())).toThrow("given back")
  expect(() => counted.add(MIB)).toThrow("given back")
  expect(reserved(ledger)).toBe(0)
})
