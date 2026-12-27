/** The new kernel's shared memory in the page's ledger. */
import { expect, test } from "bun:test"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { PageAllowance } from "../../../kernel/page/memory/page-allowance.ts"
import {
  makeAllowance,
  SharedAllowance,
} from "../../../kernel/worker/instances/shared-allowance.ts"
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
const atMost = (budget: number): SharedMemoryPlatform =>
  declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
test("a page that may not have so much says so before anything is made", () => {
  const at = kernelLayout()
  const { ledger, counted } = countedOn(atMost(MIB))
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

/** What Workers may still take, in pages. */
function leftOf(allowance: SharedAllowance): number {
  let left = 0
  for (let step = 2 ** 30; step >= 1; step /= 2) if (allowance.has(left + step)) left += step
  return left
}
const PAGE = 65536
/** What the allowance itself takes, which is less than a page. */
const OWN = makeAllowance().byteLength
test("Workers may take what is left of the page's limit, and it counts once", () => {
  const { ledger, counted } = countedOn(atMost(100 * PAGE + OWN))
  const page = new PageAllowance(counted)
  const worker = new SharedAllowance(page.words)
  expect(leftOf(worker)).toBe(100)
  expect(worker.take(30)).toBe(true)
  expect(worker.take(71)).toBe(false)
  expect(leftOf(worker)).toBe(70)
  // The page has heard of the first memory, and the second one is still on its way.
  expect(worker.take(20)).toBe(true)
  page.count(30)
  expect(leftOf(worker)).toBe(50)
  expect(reserved(ledger)).toBe(30 * PAGE + OWN)
  // Something else is made and goes again.
  const back = counted.add(10 * PAGE + 1)
  expect(leftOf(worker)).toBe(39)
  back()
  page.count(20)
  expect(leftOf(worker)).toBe(50)
  // The engine had none.
  expect(worker.take(50)).toBe(true)
  worker.giveBack(50)
  expect(leftOf(worker)).toBe(50)
  counted.add(50 * PAGE)
  expect(leftOf(worker)).toBe(0)
})
test("once a runtime is over its limit follows nothing any more, and the next one has all of it", () => {
  const platform = atMost(100 * PAGE + OWN)
  const { ledger, counted } = countedOn(platform)
  const before = new PageAllowance(counted)
  const worker = new SharedAllowance(before.words)
  expect(worker.take(60)).toBe(true)
  before.count(60)
  counted.end()
  expect(reserved(ledger)).toBe(0)
  const said = before.words.slice()
  const next = new CountedMemory(ledger.openRuntime(platform))
  const after = new PageAllowance(next)
  expect(leftOf(new SharedAllowance(after.words))).toBe(100)
  next.add(30 * PAGE)
  expect(before.words.slice()).toEqual(said)
  expect(() => before.count(1)).toThrow("given back")
})
test("what a Worker kept for forks comes back once it is lost", () => {
  const page = new PageAllowance(countedOn(atMost(100 * PAGE + OWN)).counted)
  const worker = new SharedAllowance(page.words)
  expect(worker.keep(3, 40, 10)).toBe(true)
  expect(worker.keep(3, 20, 5)).toBe(true)
  expect(worker.keep(4, 30, 7)).toBe(true)
  expect(worker.keep(4, 11, 1)).toBe(false)
  expect([worker.kept, leftOf(worker)]).toEqual([22, 10])
  worker.keepNoMore(3, 20, 5)
  expect([worker.kept, leftOf(worker)]).toEqual([17, 30])
  page.lose(3)
  expect([worker.kept, leftOf(worker)]).toEqual([7, 70])
  page.lose(3)
  expect([worker.kept, leftOf(worker)]).toEqual([7, 70])
})
test("a page without a limit gives all that they ask for", () => {
  for (const counted of [undefined, countedOn().counted]) {
    const page = new PageAllowance(counted)
    const worker = new SharedAllowance(page.words)
    for (let i = 0; i < 100; i++) expect(worker.take(65536)).toBe(true)
    page.count(65536)
    expect(worker.take(65536)).toBe(true)
  }
})
