import { expect, test } from "bun:test"
import {
  bytes,
  declareSharedMemoryPlatform,
  pages,
  PAGE_BYTES,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type RuntimeReservations,
} from "../memory/reservations.js"
import { installSharedControlAllocator } from "../memory/control.js"
import { createDirectory } from "../proc/directory/state.js"
import { ChargeState } from "../memory/shared-guest.js"

const MEMORY_PAGES = 4
const MEMORY_BYTES = MEMORY_PAGES * PAGE_BYTES

const bounded = (memories: number) =>
  declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(memories * MEMORY_BYTES),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })

/**
 * A page whose engine never collects on its own: a receipt arrives only through `collect`.
 * `engineHolds` is how many memories the engine can hold at once.
 */
function page(budget: number, engineHolds = Infinity) {
  const platform = bounded(budget)
  const native = new Set<WebAssembly.Memory>()
  const receipts = new Map<object, number[]>()
  let deliver: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(
    platform,
    undefined,
    (receive) => {
      deliver = receive
      return {
        register: (target, id) =>
          void receipts.set(target, (receipts.get(target) ?? []).concat(id)),
      }
    },
    (plan) => {
      if (native.size >= engineHolds) throw new RangeError("engine limit")
      const memory = new WebAssembly.Memory({
        initial: plan.initialPages,
        maximum: plan.actualMaximumPages,
        shared: true,
      })
      native.add(memory)
      return memory
    },
  )
  const runtime = ledger.openRuntime(platform)
  const created: WebAssembly.Memory[] = []
  let pid = 0
  const start = () => {
    const backing = runtime.sharedGuests.create({
      owner: { directory: "finished-memory", pid: ++pid, generation: 1 },
      initialPages: pages(1),
      actualMaximumPages: pages(MEMORY_PAGES),
      sourceMaximumPages: pages(MEMORY_PAGES),
    })
    const memory = Array.from(native).at(-1)!
    created.push(memory)
    return {
      memory,
      async finish() {
        await backing.fence({ kind: "no-agent" })
        expect(backing.retire()).toEqual({ kind: ChargeState.AwaitingCollection })
      },
      fail: () => backing.fail(new Error("unproven stop")),
    }
  }
  const collect = (memory: WebAssembly.Memory) => {
    native.delete(memory)
    const ids = (receipts.get(memory) ?? []).concat(receipts.get(memory.buffer) ?? [])
    for (const id of ids) deliver(id)
  }
  return { runtime, start, collect }
}
const charged = (runtime: RuntimeReservations) => runtime.snapshot().reservedBytes / MEMORY_BYTES

test("programs started one after another aren't refused while the engine collects late", async () => {
  const { runtime, start, collect } = page(4)
  const waiting: WebAssembly.Memory[] = []
  for (let run = 0; run < 20; run++) {
    const program = start()
    await program.finish()
    waiting.push(program.memory)
    // This engine collects once the page holds 6 memories: the budget and half of it again.
    if (waiting.length === 6) for (const memory of waiting.splice(0)) collect(memory)
  }
  expect(charged(runtime)).toBe(2)
  expect(runtime.snapshot()).toMatchObject({ uncollectedBytes: 0 })
})

test("uncounted memory the engine still holds never exceeds half the budget", async () => {
  const { runtime, start, collect } = page(4)
  const programs = []
  for (let run = 0; run < 6; run++) {
    const program = start()
    await program.finish()
    programs.push(program)
  }
  const full = {
    reservedBytes: MEMORY_BYTES * 4,
    awaitingReleaseBytes: MEMORY_BYTES * 4,
    uncollectedBytes: MEMORY_BYTES * 2,
  }
  expect(runtime.snapshot()).toMatchObject(full)
  expect(() => start()).toThrow(`${MEMORY_BYTES * 2} released but not collected`)
  expect(runtime.snapshot()).toMatchObject(full)
  collect(programs[0]!.memory)
  start()
  expect(runtime.snapshot()).toMatchObject({
    reservedBytes: MEMORY_BYTES * 4,
    uncollectedBytes: MEMORY_BYTES * 2,
  })
})

test("a charge that doesn't fit uncounts finished memory oldest first, and only as much as it needs", async () => {
  const { runtime, start, collect } = page(3)
  const first = start()
  const second = start()
  await second.finish()
  await first.finish()
  start()
  expect(charged(runtime)).toBe(3)
  start()
  expect(charged(runtime)).toBe(3)
  // The oldest memory's charge is already back. Its late receipts return nothing more.
  collect(first.memory)
  expect(charged(runtime)).toBe(3)
  collect(second.memory)
  expect(charged(runtime)).toBe(2)
})

test("a new command's control buffers get the room finished memory takes", async () => {
  // Where a page of short programs was refused: the process directory of the next command.
  const { runtime, start } = page(3)
  for (let run = 0; run < 3; run++) await start().finish()
  const restore = installSharedControlAllocator((length) =>
    runtime.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
  )
  try {
    expect(createDirectory(1).byteLength).toBeGreaterThan(0)
  } finally {
    restore()
  }
  expect(runtime.snapshot()).toMatchObject({
    awaitingReleaseBytes: MEMORY_BYTES * 2,
    uncollectedBytes: MEMORY_BYTES,
  })
})

test("a charge that can't fit is refused at once and leaves every finished memory counted", async () => {
  const { runtime, start } = page(3)
  start()
  await start().finish()
  await start().finish()
  const request = () =>
    runtime.buffer("control", { kind: "fixed-buffer", length: bytes(MEMORY_BYTES * 2 + 1) })
  expect(request).toThrow(SharedMemoryAdmissionError)
  expect(request).toThrow(`${MEMORY_BYTES * 2} awaiting release`)
  expect(runtime.snapshot()).toMatchObject({
    reservedBytes: MEMORY_BYTES * 3,
    awaitingReleaseBytes: MEMORY_BYTES * 2,
  })
})

test("memory a Worker may still map keeps its charge", () => {
  const { runtime, start } = page(2)
  start()
  start().fail()
  expect(() => start()).toThrow(SharedMemoryAdmissionError)
  expect(runtime.snapshot()).toMatchObject({
    reservedBytes: MEMORY_BYTES * 2,
    debtBytes: MEMORY_BYTES,
  })
})

test("a native refusal after memory was uncounted learns a cap that still counts it", async () => {
  // The budget holds 4 memories, the engine 4 as well, and it has not collected the finished ones.
  const { runtime, start, collect } = page(4, 4)
  const finished = [start(), start()]
  for (const memory of finished) await memory.finish()
  start()
  start()
  expect(() => start()).toThrow(SharedMemoryAdmissionError)
  expect(runtime.snapshot()).toMatchObject({ effectiveBudgetBytes: MEMORY_BYTES * 4 })
  for (const { memory } of finished) collect(memory)
  start()
  start()
  expect(charged(runtime)).toBe(4)
})
