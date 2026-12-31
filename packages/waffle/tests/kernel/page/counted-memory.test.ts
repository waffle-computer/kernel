/** The new kernel's shared memory in the page's ledger. */
import { selectedCore } from "../host-reply.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { PageAllowance } from "../../../kernel/page/memory/page-allowance.ts"
import { ALL_ROOM, needs, memoryCalls } from "../given-memory.ts"
import {
  bytes,
  declareSharedMemoryPlatform,
  defaultSharedMemoryPlatform,
  type SharedMemoryPlatform,
} from "../../../memory/platform.ts"
import { SharedMemoryAdmissionError, SharedMemoryLedger } from "../../../memory/reservations.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { G, P, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { chooseForFile } from "../scene.ts"
import { PlayedWorker } from "./played.ts"
import { pageStore } from "./page-store.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

const MIB = 2 ** 20
const PAGE = 65536
function countedOn(platform: SharedMemoryPlatform = defaultSharedMemoryPlatform) {
  const ledger = new SharedMemoryLedger(platform)
  return { ledger, counted: new CountedMemory(ledger.openRuntime(platform)) }
}
/** Of all tables together. */
const bytesOf = ({ base, bytes }: KernelLayout): number =>
  base * Int32Array.BYTES_PER_ELEMENT + bytes
const reserved = (ledger: SharedMemoryLedger): number => ledger.snapshot().reservedBytes

test("tables and what Workers have made count until all of them are gone", () => {
  const { ledger, counted } = countedOn()
  const at = kernelLayout()
  const tables = counted.make(bytesOf(at))
  counted.addWasm((256 * MIB) / PAGE)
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
  expect(() => counted.make(bytesOf(at))).toThrow(SharedMemoryAdmissionError)
  expect(reserved(ledger)).toBe(0)
})
test("an unobservable disk still counts after disposal", () => {
  const { ledger, counted } = countedOn(atMost(PAGE))
  counted.addWasm(1)
  const disk = new PlayedWorker() as unknown as Worker
  counted.sentToDisk(disk)
  counted.diskTookOver(disk)
  counted.end(false)
  counted.end()
  expect(reserved(ledger)).toBe(PAGE)
})

test("a discarded disk and its replacement must each return their own charge", () => {
  const { ledger, counted } = countedOn(atMost(PAGE))
  counted.addWasm(1)
  const first = new PlayedWorker()
  const next = new PlayedWorker()
  for (const disk of [first, next]) {
    const worker = disk as unknown as Worker
    counted.sentToDisk(worker)
    counted.sentToDisk(worker)
    counted.endDisk(worker)
  }
  counted.end()
  next.onmessage!({ data: { dropped: true } })
  expect(reserved(ledger)).toBe(PAGE)
  first.onmessage!({ data: { dropped: true } })
  expect(reserved(ledger)).toBe(0)
})

test("a Worker that never had setup needs no lock check when it cannot be asked to drop", () => {
  class Silent extends PlayedWorker {
    override postMessage(): void {
      throw new Error("already gone")
    }
  }
  const { ledger, counted } = countedOn(atMost(PAGE))
  const disk = new Silent()
  const worker = disk as unknown as Worker
  counted.addWasm(1)
  counted.sentToDisk(worker)
  counted.endDisk(worker)
  counted.end()
  expect(disk.isEnded).toBe(true)
  expect(reserved(ledger)).toBe(0)
})

function silentDisk() {
  const { ledger, counted } = countedOn(atMost(PAGE))
  const disk = new PlayedWorker()
  const worker = disk as unknown as Worker
  const checking = Promise.withResolvers<AbortSignal>()
  const gone = Promise.withResolvers<void>()
  counted.addWasm(1)
  counted.sentToDisk(worker)
  counted.endDisk(worker, (over) => {
    checking.resolve(over)
    return gone.promise
  })
  counted.end()
  return { ledger, disk, checking: checking.promise, gone }
}

test("a silent disk keeps its charge until termination and release of its lock", async () => {
  const { ledger, disk, checking, gone } = silentDisk()
  expect(disk.isEnded).toBe(false)
  await checking
  expect(disk.isEnded).toBe(true)
  expect(reserved(ledger)).toBe(PAGE)
  gone.resolve()
  await gone.promise
  expect(reserved(ledger)).toBe(0)
})

test("a late disk reply releases the charge and cancels the wait for its lock", async () => {
  const { ledger, disk, checking, gone } = silentDisk()
  const signal = await checking
  expect(signal.aborted).toBe(false)
  disk.onmessage!({ data: { dropped: true } })
  expect(signal.aborted).toBe(true)
  expect(reserved(ledger)).toBe(0)
  gone.resolve()
  await gone.promise
  expect(ledger.snapshot().holders).toEqual([])
})

test("a runtime that never began leaves nothing, and a second end changes nothing", () => {
  const { ledger, counted } = countedOn()
  counted.endUnused()
  counted.end()
  expect(ledger.snapshot().holders).toEqual([])
  expect(() => counted.make(bytesOf(kernelLayout()))).toThrow("given back")
  expect(() => counted.add(MIB)).toThrow("given back")
  expect(reserved(ledger)).toBe(0)
})

/** What stands for the kernel, and for the Workers that make memories. */
function workers() {
  const { kernel, tasks } = makeWorld()
  const slots = tasks.map(({ slot }) => slot).values()
  return {
    owner: selectedCore(kernel),
    left: (): number => kernel.memoryLeft(0),
    /** A Worker makes a memory that may become so large. Whether it may, and how to give that up again. */
    makes(most: number): (() => void) | undefined {
      const slot = slots.next().value!
      const isKept = memoryCalls(kernel).keepMemory(slot, needs({ most }), ALL_ROOM)
      expect(typeof isKept).toBe("boolean")
      if (!isKept) return undefined
      const home = kernel.proc(slot, P.Home)
      expect(kernel.proc(home, P.KeptMemory)).toBeGreaterThan(0)
      return () => {
        memoryCalls(kernel).giveUpMemory(slot)
        expect(kernel.proc(home, P.KeptMemory)).toBe(0)
      }
    },
  }
}
test("the page publishes the memory limit immediately, even while it holds the lock", () => {
  const { page, core } = pageStore()
  const { counted } = countedOn(atMost(100 * PAGE))
  const owner = core!
  const publish = spyOn(owner.needed, "limitMemories")
  const word = () => Atomics.load(page.words, G.MemoryLimit)
  const limit = (pages: number, expected: number) => {
    owner.limitMemories(pages)
    expect(word()).toBe(expected + 1)
    expect(page.memoryLeft(0)).toBe(expected)
  }
  expect(word()).toBe(0)
  const lock = new LockKeeper(page, PAGE_OWNER)
  lock.take()
  try {
    new PageAllowance(counted, owner)
    expect(word()).toBe(101)
    const release = counted.add(PAGE + 1)
    expect(word()).toBe(99)
    release()
    expect(word()).toBe(101)
    limit(-1, 0)
    limit(Infinity, 0x7fff_fffe)
    limit(32, 32)
    expect(holderOf(page)).toBe(PAGE_OWNER + 1)
    expect(publish.mock.calls).toEqual([[100], [98], [100], [-1], [Infinity], [32]])
  } finally {
    lock.drop()
    publish.mockRestore()
    counted.end()
  }
})

test("Workers may take what is left of the page's limit, and it counts once", () => {
  const { ledger, counted } = countedOn(atMost(100 * PAGE))
  const { owner, left, makes } = workers()
  const page = new PageAllowance(counted, owner)
  expect(left()).toBe(100)
  expect(makes(30)).toBeDefined()
  expect(makes(71)).toBeUndefined()
  expect(left()).toBe(70)
  // The page has heard of the first memory, and the second one is still on its way.
  expect(makes(20)).toBeDefined()
  page.count(30)
  expect(left()).toBe(50)
  expect(reserved(ledger)).toBe(30 * PAGE)
  // Something else is made and goes again.
  const back = counted.add(10 * PAGE + 1)
  expect(left()).toBe(39)
  back()
  page.count(20)
  expect(left()).toBe(50)
  // The engine had none.
  makes(50)!()
  expect(left()).toBe(50)
  counted.add(50 * PAGE)
  expect(left()).toBe(0)
})
test("a refused Worker report cannot give its memory to another Worker", () => {
  const most = 4160
  const spare = 6
  const { counted, ledger } = countedOn(atMost((most + spare) * PAGE))
  const { owner, left, makes } = workers()
  const page = new PageAllowance(counted, owner)
  expect(makes(most)).toBeDefined()
  // A fixed buffer takes the last page before the Worker reports its memory.
  const release = counted.add((spare + 1) * PAGE)
  expect(() => page.count(most)).toThrow(SharedMemoryAdmissionError)
  release()
  expect(reserved(ledger)).toBe(0)
  expect(left()).toBe(spare)
  expect(makes(most)).toBeUndefined()
  expect(makes(spare)).toBeDefined()
  page.count(spare)
  expect(left()).toBe(0)
  counted.end()
})
test("once a runtime is over its limit follows nothing any more, and the next one has all of it", () => {
  const platform = atMost(100 * PAGE)
  const { ledger, counted } = countedOn(platform)
  const before = workers()
  const page = new PageAllowance(counted, before.owner)
  expect(before.makes(60)).toBeDefined()
  page.count(60)
  counted.end()
  expect(reserved(ledger)).toBe(0)
  const said = before.left()
  const next = new CountedMemory(ledger.openRuntime(platform))
  const after = workers()
  new PageAllowance(next, after.owner)
  expect(after.left()).toBe(100)
  next.add(30 * PAGE)
  expect(after.left()).toBe(70)
  expect(before.left()).toBe(said)
  expect(() => page.count(1)).toThrow("given back")
})
test("what an unproven end keeps is missing for the next runtime, and the limit of the first one follows nothing any more", () => {
  const platform = atMost(100 * PAGE)
  const { ledger, counted } = countedOn(platform)
  const before = workers()
  const page = new PageAllowance(counted, before.owner)
  counted.make(10 * PAGE)
  counted.addWasm(20)
  counted.sentToWorker()
  counted.end(false)
  const said = before.left()
  expect(said).toBe(70)
  const next = new CountedMemory(ledger.openRuntime(platform))
  const after = workers()
  new PageAllowance(next, after.owner)
  expect(after.left()).toBe(70)
  next.add(30 * PAGE)
  expect(after.left()).toBe(40)
  expect(before.left()).toBe(said)
  expect(() => next.add(41 * PAGE)).toThrow(SharedMemoryAdmissionError)
  expect(() => page.count(1)).toThrow("given back")
})

test.each([
  { proof: "without proof stays", isProven: false, left: PAGE },
  { proof: "with proof has gone before", isProven: true, left: 0 },
])(
  "the charge of a fixed table $proof when the page's own handle is collected and a Worker still has a copy",
  ({ isProven, left }) => {
    for (const sharedMemory of [true, false]) {
      const platform = declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(100 * PAGE),
        counts: { fixedBuffer: true, sharedMemory, privateMemory: false },
      })
      let collect = (_: number): void => {}
      const receipts: { readonly target: object; readonly id: number }[] = []
      const ledger = new SharedMemoryLedger(platform, undefined, (receive) => {
        collect = receive
        return { register: (target, id) => void receipts.push({ target, id }) }
      })
      const counted = new CountedMemory(ledger.openRuntime(platform))
      const table = counted.make(PAGE)
      const copy = structuredClone(table)
      counted.sentToWorker()
      counted.end(isProven)
      const own = receipts.filter(({ target }) => target === table)
      expect(own).toHaveLength(1)
      collect(own[0]!.id)
      expect(copy.byteLength).toBe(PAGE)
      expect(reserved(ledger)).toBe(left)
    }
  },
)
test("a page without a limit gives all that they ask for", () => {
  for (const counted of [undefined, countedOn().counted]) {
    const { owner, makes } = workers()
    const page = new PageAllowance(counted, owner)
    expect(makes(65536)).toBeDefined()
    page.count(65536)
    expect(makes(2 ** 30)).toBeDefined()
  }
})

test("a shared-memory-only budget charges program maxima once and ignores control buffers", () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(100 * PAGE),
    counts: { fixedBuffer: false, sharedMemory: true, privateMemory: false },
  })
  const { ledger, counted } = countedOn(platform)
  const { owner, left, makes } = workers()
  const page = new PageAllowance(counted, owner)
  counted.make(PAGE)
  counted.add(PAGE)
  expect(reserved(ledger)).toBe(0)
  expect(makes(60)).toBeDefined()
  page.count(60)
  expect(reserved(ledger)).toBe(60 * PAGE)
  expect(left()).toBe(40)
  expect(makes(41)).toBeUndefined()
  counted.end()
  expect(reserved(ledger)).toBe(0)
})

test("a fixed-buffer-only budget does not cap or charge shared Wasm", () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(PAGE),
    counts: { fixedBuffer: true, sharedMemory: false, privateMemory: false },
  })
  const { ledger, counted } = countedOn(platform)
  counted.make(PAGE)
  const { owner, makes } = workers()
  const page = new PageAllowance(counted, owner)
  expect(makes(60)).toBeDefined()
  page.count(60)
  expect(reserved(ledger)).toBe(PAGE)
  counted.end()
  expect(reserved(ledger)).toBe(0)
})
