import { afterAll, afterEach, expect, test } from "bun:test"
import {
  BufferAction,
  Busy,
  MappingCalls,
  PartState,
} from "../../../../kernel/shared-memory/calls.ts"
import type { FromPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import type { WorkerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { DISK_OWNER, Errno, LANES } from "../../../../kernel/tables/layout.ts"
import { PAGE } from "../../core/mapping-fixture.ts"
import type { RustCore } from "../../core.ts"
import { chooseForFile } from "../../scene.ts"
import { Scene, SIZE } from "./fixture.ts"

await chooseForFile(afterAll)
let scene: Scene
afterEach(() => scene?.page.leave()(true))

test("a single charge and one wrapper per Worker through retirement and row reuse", async () => {
  scene = new Scene()
  const first = scene.join(scene.core.worker)
  const disk = scene.join(DISK_OWNER)
  const a = scene.begin()
  const part = a.part
  const one = first.local.request(part)
  expect(first.local.request(part)).toBe(one)
  expect(await Promise.all([one, scene.page.request(part)])).toEqual([0, 0])
  expect(scene.state(part)).toBe(PartState.Ready)
  expect(scene.reader.part().stored).toBe(false)
  expect(disk.messages).toEqual([])
  expect(await disk.local.request(part)).toBe(Errno.AGAIN)
  const buffer = first.local.get(part)!
  expect(buffer.byteLength).toBe(SIZE)
  expect(buffer.growable).toBe(false)
  expect(scene.ledger.snapshot().reservedBytes).toBe(SIZE)
  const later = scene.join(LANES)
  expect(await later.local.request(part)).toBe(0)
  scene.page.welcome(first.target)
  expect(await scene.page.request(part)).toBe(0)
  expect(first.messages.filter((mail) => "home" in mail)).toHaveLength(1)
  expect(first.local.get(part)).toBe(buffer)
  expect(later.local.get(part)).toBe(buffer)
  expect(scene.state(part)).toBe(PartState.Ready)
  expect(scene.reader.part().high).toBe(0x80000000)
  scene.rollback(a)
  first.local.leaving(part)
  scene.page.leaving(part)
  await scene.freed(part)
  expect(later.local.get(part)).toBeUndefined()
  expect(first.local.get(part)).toBeUndefined()
  expect(scene.ledger.snapshot().uncollectedBytes).toBe(SIZE)
  const b = scene.begin()
  expect(b.part).toBe(part)
  expect(await first.local.request(part)).toBe(0)
  expect(first.local.get(part)).not.toBe(buffer)
  scene.rollback(b)
  scene.page.leaving(part)
  await scene.freed(part)
  expect(scene.errors).toEqual([])
})

test("the last drop makes room for exactly one retry of a refused charge", async () => {
  scene = new Scene()
  const a = scene.begin()
  const delayed = Promise.withResolvers<FromPage>()
  const worker = scene.join(scene.core.worker, (message, local) => {
    if ("forgetPart" in message && message.forgetPart === a.part) delayed.resolve(message)
    else local.receive(message)
  })
  expect(await worker.local.request(a.part)).toBe(0)
  scene.rollback(a)
  const b = scene.begin(PAGE)
  const next = worker.local.request(b.part)
  const drop = await delayed.promise
  expect(scene.ledger.snapshot().reservedBytes).toBe(SIZE)
  expect(scene.state(b.part)).toBe(PartState.Asked)
  expect(scene.state(a.part)).toBe(PartState.Leaving)
  worker.local.receive(drop)
  expect(await next).toBe(0)
  expect(scene.state(a.part)).toBe(PartState.None)
  expect(scene.page.get(b.part)?.byteLength).toBe(SIZE)
  expect(scene.ledger.snapshot().reservedBytes).toBe(SIZE)
  scene.rollback(b)
  scene.page.leaving(b.part)
  await scene.freed(b.part)
})

/** A Worker that hears only in a later turn that it has to drop something. */
function dropsLater(message: FromPage, local: WorkerBuffers): void {
  if ("forgetPart" in message) setTimeout(() => local.receive(message))
  else local.receive(message)
}

test("a large part waits for as many others to go as it needs", async () => {
  scene = new Scene({ budget: 2 * SIZE })
  const { local } = scene.join(scene.core.worker, dropsLater)
  const leaving = [scene.begin(), scene.begin(PAGE)]
  for (const { part } of leaving) expect(await local.request(part)).toBe(0)
  for (const begun of leaving) scene.rollback(begun)
  const large = scene.begin(2 * PAGE, 2 * PAGE)
  expect(await local.request(large.part)).toBe(0)
  expect(local.get(large.part)?.byteLength).toBe(2 * SIZE)
  expect(leaving.map(({ part }) => scene.state(part))).toEqual([PartState.None, PartState.None])
  scene.rollback(large)
  scene.page.leaving(large.part)
  await scene.freed(large.part)
  expect(scene.errors).toEqual([])
})

type Free = (caller: number, part: number, action: BufferAction, owner: number) => number
/** The same core, whose `mapping_buffer` throws when it is to free this part. */
function neverFrees(own: RustCore, stuck: () => number): RustCore {
  const { mapping_buffer } = own.kernel as unknown as { mapping_buffer: Free }
  const free: Free = (caller, part, action, owner) => {
    if (action === BufferAction.Free && part === stuck()) throw new Error("the call fails")
    return mapping_buffer(caller, part, action, owner)
  }
  return Object.create(own, { kernel: { value: { ...own.kernel, mapping_buffer: free } } })
}

test("a part that fails to go is told once for each request, and makes no room", async () => {
  let stuck = 0
  scene = new Scene({
    budget: 3 * SIZE,
    pageCore: (own) => neverFrees(own, () => stuck),
  })
  const { local } = scene.join(scene.core.worker, dropsLater)
  const leaving = [scene.begin(), scene.begin(PAGE), scene.begin(2 * PAGE)]
  const [first] = leaving as [(typeof leaving)[number]]
  for (const { part } of leaving) expect(await local.request(part)).toBe(0)
  stuck = first.part
  for (const begun of leaving) scene.rollback(begun)
  // It needs the room of both others, so it waits twice.
  const next = scene.begin(3 * PAGE, 2 * PAGE)
  expect(await local.request(next.part)).toBe(0)
  expect(scene.errors).toHaveLength(1)
  const last = scene.begin(5 * PAGE)
  expect(await local.request(last.part)).toBe(Errno.NOMEM)
  expect(scene.errors).toHaveLength(2)
  expect(scene.state(first.part)).toBe(PartState.Leaving)
  stuck = 0
  for (const begun of [next, last]) scene.rollback(begun)
  for (const { part } of [first, next, last]) scene.page.leaving(part)
  for (const { part } of [first, next, last]) expect(await scene.page.request(part)).not.toBe(0)
  await scene.freed(first.part)
})

for (const config of [{ budget: SIZE - 1 }, { counted: false }]) {
  test(`refusal wakes all waiters and sends no buffer ${JSON.stringify(config)}`, async () => {
    scene = new Scene(config)
    const a = scene.begin()
    const one = scene.join(scene.core.worker)
    const two = scene.join(LANES, () => {})
    const results = await Promise.all([one.local.request(a.part), two.local.request(a.part)])
    expect(results).toEqual([Errno.NOMEM, Errno.NOMEM])
    expect(scene.state(a.part)).toBe(PartState.Refused)
    expect(scene.reader.part().low | scene.reader.part().high).toBe(0)
    expect(one.messages.some((mail) => "home" in mail)).toBe(false)
    expect(scene.page.get(a.part)).toBeUndefined()
    scene.rollback(a)
    scene.page.leaving(a.part)
    await scene.freed(a.part)
  })
}

test("a failed post undoes only that Share and a later request can try again", async () => {
  scene = new Scene({ stored: true })
  const disk = scene.join(DISK_OWNER)
  const error = new Error("failed post")
  let refused = true
  const worker = scene.join(scene.core.worker, (mail, local) => {
    if ("home" in mail && refused) throw error
    local.receive(mail)
  })
  const a = scene.begin()
  expect(await worker.local.request(a.part)).toBe(Errno.IO)
  expect(scene.errors).toEqual([error])
  expect(scene.state(a.part)).toBe(PartState.Ready)
  expect(scene.reader.part().low).toBe(0)
  expect(scene.reader.part().disk).toBe(2)
  expect(disk.local.get(a.part)?.byteLength).toBe(SIZE)
  refused = false
  expect(await worker.local.request(a.part)).toBe(0)
  expect(worker.local.get(a.part)).toBe(disk.local.get(a.part))
  scene.rollback(a)
  disk.local.leaving(a.part)
  await scene.freed(a.part)
  expect(disk.local.get(a.part)).toBeUndefined()
})

test("a request fails although neither its buffer nor its answer could be posted at first", async () => {
  scene = new Scene({ stored: true })
  const first = scene.join(scene.core.worker)
  const a = scene.begin()
  await scene.fill(a, first.local)
  const error = new Error("failed post")
  let failures = 0
  // The buffer, its answer, and that answer once more.
  const disk = scene.join(DISK_OWNER, (mail, local) => {
    if (failures++ < 3) throw error
    local.receive(mail)
  })
  // Because it has just joined, the page has tried by itself.
  expect(await scene.page.request(a.part)).toBe(0)
  failures = 0
  expect(await disk.local.request(a.part)).toBe(Errno.IO)
  expect(scene.errors).toEqual(Array.from({ length: 4 }, () => error))
  expect(disk.local.isDue()).toBe(false)
  expect(await disk.local.request(a.part)).toBe(0)
  expect(disk.local.get(a.part)).toBe(first.local.get(a.part))
  scene.commitAndUnmap(a.first)
  scene.retire(a.part)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
})

test("a failed post is undone also when its recipient holds the part for a moment", async () => {
  scene = new Scene({ stored: true })
  const a = scene.begin()
  expect(await scene.page.request(a.part)).toBe(0)
  const core = scene.forWorker(DISK_OWNER)
  const calls = new MappingCalls(core)
  const busy = (what: Busy): number => calls.call("mapping_busy", core.caller(0), a.part, what)
  const error = new Error("failed post")
  let fails = true
  const disk = scene.join(DISK_OWNER, (mail, local) => {
    if (!fails) return local.receive(mail)
    // It finds the mark and doesn't know that no buffer comes.
    expect(busy(Busy.Take)).toBe(0)
    throw error
  })
  // By then it was tried once to undo that.
  await Bun.sleep(1)
  expect(scene.reader.call("mapping_part", scene.agent.caller(0), a.part)).toBe(PartState.Ready)
  expect(scene.reader.part().disk).toBe(2)
  expect(scene.woken).toEqual([])
  fails = false
  expect(busy(Busy.Release)).toBe(0)
  expect(await scene.page.request(a.part)).toBe(0)
  expect(scene.state(a.part)).toBe(PartState.Ready)
  expect(scene.reader.part().disk).toBe(0)
  expect(scene.woken).toEqual([DISK_OWNER])
  expect(scene.errors).toEqual([error])
  expect(await disk.local.request(a.part)).toBe(0)
  expect(disk.local.get(a.part)).toBe(scene.page.get(a.part))
  scene.rollback(a)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
})

test("a failed start cannot claim the bit of its replacement", async () => {
  scene = new Scene()
  const a = scene.begin()
  expect(await scene.page.request(a.part)).toBe(0)
  const old = scene.join(LANES)
  const next = scene.join(LANES)
  scene.page.receive(old.target, { wantPart: a.part, request: 1 })
  expect(await scene.page.request(a.part)).toBe(0)
  expect(old.messages).toHaveLength(0)
  expect(next.local.get(a.part)).toBe(scene.page.get(a.part))
  scene.rollback(a)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
})

test("a blocked delivery cannot outlive termination or refund an unproven mapping", async () => {
  scene = new Scene()
  const a = scene.begin()
  const arrived = Promise.withResolvers<void>()
  const recipient = scene.join(LANES, (message) => {
    if ("home" in message) arrived.resolve()
  })
  const wanted = recipient.local.request(a.part)
  await arrived.promise
  recipient.local.close()
  expect(await wanted).toBe(Errno.IO)
  scene.page.stop()
  expect(await scene.page.request(a.part)).toBe(Errno.IO)
  expect(scene.ledger.snapshot().reservedBytes).toBe(SIZE)
  scene.page.leave()(false)
  expect(scene.ledger.snapshot().debtBytes).toBe(SIZE)
  expect(scene.page.get(a.part)).toBeUndefined()
})

test("lock contention leaves the page free to run, then delivery resumes", async () => {
  scene = new Scene()
  const a = scene.begin()
  const { mutex } = scene.world.kernel
  mutex.take()
  let delivery: Promise<number>
  try {
    delivery = scene.page.request(a.part)
    await Promise.resolve()
    expect(scene.page.get(a.part)).toBeUndefined()
    expect(mutex.held()).toBe(true)
  } finally {
    mutex.drop()
  }
  expect(await delivery).toBe(0)
  expect(scene.page.get(a.part)?.byteLength).toBe(SIZE)
  scene.rollback(a)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
  expect(scene.errors).toEqual([])
})
