import { afterEach, expect, test } from "bun:test"
import {
  MEMBER_CELL_WORDS,
  WAIT_ADDR,
  WAIT_CLOSED,
  WAIT_EPOCH,
  WAIT_WIDTH,
} from "../group/protocol.ts"
import { MemoryGroups, type MemberLease } from "../group/state.ts"
import {
  SharedMemoryLedger,
  declareSharedMemoryPlatform,
  type ReservationAllocator,
} from "../memory/reservations.ts"
import { replaceNativeProperty } from "./fixtures/native-property.ts"

const leases: MemberLease[] = []
const ports: MessagePort[] = []
afterEach(() => {
  for (const lease of leases) {
    lease.stopRequested()
    lease.abort()
    lease.stopped()
  }
  for (const port of ports) port.close()
  leases.length = ports.length = 0
})

function setup() {
  const groups = new MemoryGroups({ maximumPages: 4, members: 4 })
  let pid = 0
  const reserve = (join: "new" | MemberLease = "new") => {
    const lease = groups.admit(++pid, "futex", join === "new" ? "new" : join.group)
    leases.push(lease)
    return lease
  }
  return { groups, reserve }
}

/** Admits the member. No Worker starts, so its cells keep what the test writes. */
function launch(lease: MemberLease) {
  const { request } = lease.launch()
  ports.push(request.port)
  return { cells: new Int32Array(request.reply) }
}

test("reserved successor and retained pre-attempt failure block closure", () => {
  const { groups, reserve } = setup()
  const a = reserve(),
    b = reserve(a),
    successor = reserve(a)
  const f = launch(a),
    g = launch(b)
  a.stopRequested()
  b.failed()
  expect(Atomics.load(f.cells, WAIT_CLOSED)).toBe(0)
  successor.abort()
  expect(Atomics.load(f.cells, WAIT_CLOSED)).toBe(0)
  b.stopRequested()
  expect(Atomics.load(f.cells, WAIT_CLOSED)).toBe(1)
  expect(Atomics.load(g.cells, WAIT_CLOSED)).toBe(1)
  expect(groups.snapshot()[0]?.retained).toBe(1)
  expect(groups.budget.committed).toBeGreaterThan(0)
})

test("reserved leases stay launchable, and their abort retries the last terminal decision", () => {
  const { reserve } = setup()
  const a = reserve(),
    successor = reserve(a)
  const f = launch(a)
  a.stopRequested()
  expect(Atomics.load(f.cells, WAIT_CLOSED)).toBe(0)
  const next = launch(successor)
  successor.stopRequested()
  expect(Atomics.load(next.cells, WAIT_CLOSED)).toBe(1)
})

test("an exact exec rollback never reopens a terminal seal", () => {
  const { groups, reserve } = setup()
  const a = reserve()
  launch(a)
  const closing = a.closeAdmission()
  a.stopRequested()
  closing.rollback()
  expect(() => groups.admit(99, "futex", a.group)).toThrow("admission is closed")
})

test("unsigned high-address snapshots and both widths use an i32 byte location and fresh bounds", () => {
  const { groups, reserve } = setup()
  const a = reserve()
  const f = launch(a)
  const owner = groups.owner(a.group)!
  const memory = Reflect.get(owner, "memory")
  const realNotify = Atomics.notify
  const locations: number[] = []
  // A small view stands in only for the byte-length descriptor. No 4 GiB allocation.
  let byteLength = 0x100000000
  const restoreBuffer = replaceNativeProperty(memory, "buffer", { get: () => ({ byteLength }) })
  const realInt32 = globalThis.Int32Array
  globalThis.Int32Array = new Proxy(realInt32, {
    construct(_target, [, address]: [unknown, number]) {
      locations.push(address)
      return new realInt32(1)
    },
  })
  Atomics.notify = () => 0
  try {
    for (const width of [4, 8]) {
      Atomics.store(f.cells, WAIT_ADDR, 0x80000000)
      Atomics.store(f.cells, WAIT_WIDTH, width)
      Atomics.store(f.cells, WAIT_EPOCH, 1)
      Reflect.apply(Reflect.get(owner, "closeWait"), owner, [f.cells])
    }
    expect(locations).toEqual([0x80000000, 0x80000000])
    byteLength = 64
    Reflect.apply(Reflect.get(owner, "closeWait"), owner, [f.cells])
    expect(locations).toHaveLength(2)
  } finally {
    globalThis.Int32Array = realInt32
    Atomics.notify = realNotify
    restoreBuffer()
  }
  expect(f.cells.byteLength).toBe(MEMBER_CELL_WORDS * 4)
})

test("incarnation controls add 20 counted bytes and retired records retain their collection charge", () => {
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" })
  const receipts: { target: WeakRef<object>; id: number }[] = []
  let collect: (id: number) => void = () => {}
  const runtime = new SharedMemoryLedger(platform, undefined, (receive) => {
    collect = receive
    return {
      register(target, id) {
        receipts.push({ target: new WeakRef(target), id })
      },
    }
  }).openRuntime(platform)
  const groups = new MemoryGroups({ maximumPages: 4 }, runtime.groups, runtime.sizing)
  const a = groups.admit(1, "charge", "new"),
    b = groups.admit(2, "charge", a.group)
  leases.push(a, b)
  const before = runtime.snapshot().reservedBytes
  const launched = a.launch()
  ports.push(launched.request.port)
  expect(launched.request.reply.byteLength).toBe(36 + 20)
  expect(runtime.snapshot().reservedBytes - before).toBe(56)
  const receipt = receipts.find((entry) => entry.target.deref() === launched.request.reply)!
  expect(receipt).toBeDefined()
  a.stopped()
  expect(Reflect.get(groups.owner(a.group)!, "retiredWaits")).toHaveLength(1)
  expect(runtime.snapshot().reservedBytes - before).toBe(56)
  b.abort()
  expect(Reflect.get(groups.owner(a.group)!, "retiredWaits")).toEqual([])
  // Inject the ledger's collection receipt, not a claim about physical/native collection.
  const charged = runtime.snapshot().reservedBytes
  collect(receipt.id)
  expect(charged - runtime.snapshot().reservedBytes).toBe(56)
  runtime.dispose()
})

test("a refused 14-word control construction refunds its provisional reservation", () => {
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" })
  const allocator: ReservationAllocator = {
    buffer(shape) {
      if (shape.kind === "fixed-buffer" && shape.length === MEMBER_CELL_WORDS * 4)
        throw new Error("control construction failed")
      return shape.kind === "fixed-buffer"
        ? new SharedArrayBuffer(shape.length)
        : new SharedArrayBuffer(shape.initial, { maxByteLength: shape.maximum })
    },
    memory(shape) {
      return new WebAssembly.Memory({
        initial: shape.kind === "fixed" ? shape.pages : 1,
        maximum: shape.kind === "fixed" ? shape.pages : shape.maximumPages,
        shared: true,
      })
    },
  }
  const runtime = new SharedMemoryLedger(platform, allocator).openRuntime(platform)
  const groups = new MemoryGroups({ maximumPages: 4 }, runtime.groups, runtime.sizing)
  const lease = groups.admit(1, "charge", "new")
  leases.push(lease)
  const before = runtime.snapshot().reservedBytes
  expect(() => lease.launch()).toThrow("control construction failed")
  expect(runtime.snapshot().reservedBytes).toBe(before)
  lease.abort()
  runtime.dispose()
})
