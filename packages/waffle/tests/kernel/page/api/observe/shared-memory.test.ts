/** What a page is told about its shared memory, and whether a program would still fit in. */
import { afterAll, afterEach, expect, test } from "bun:test"
import {
  bytes,
  type CountedKinds,
  declareSharedMemoryPlatform,
  defaultSharedMemoryPlatform,
  pages,
} from "../../../../../memory/platform.ts"
import {
  GroupPlan,
  pageSharedMemoryLedger,
  type ProcessPlan,
  SharedMemoryAdmissionError,
} from "../../../../../memory/reservations.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { MAX_WORKERS } from "../../../../../kernel/tables/layout.ts"
import { makeRuntime } from "../fake-worker.ts"
import { startLater } from "../start-later.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const MIB = 2 ** 20
const PAGE_BYTES = 65536
/** What the kernel makes for every program with threads: what the program may use, and in WebKit, whose engine Bun has, a page for each Worker. */
const reservedFor = (size: number): number => size + MAX_WORKERS * PAGE_BYTES
const THREADS_MEMORY = reservedFor(256 * MIB)
const ALL_KINDS: CountedKinds = { fixedBuffer: true, sharedMemory: true, privateMemory: true }

const ends: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) await end()
})
const endLater = (runtime: Runtime): void => void ends.push(() => runtime.dispose())
/** A page that may make so much more than what it has. All tests of a run share its list. */
function boundedTo(more: number, counts = ALL_KINDS) {
  const { reservedBytes } = pageSharedMemoryLedger(defaultSharedMemoryPlatform).snapshot()
  const budget = reservedBytes + more
  const sharedMemory = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts,
  })
  const { runtime, life, reject } = startLater({ sharedMemory })
  const { memory, signal } = life!
  // Its system never comes, and gives that up at the end.
  signal.addEventListener("abort", () => reject(signal.reason))
  endLater(runtime)
  ends.push(() => memory.end())
  return { runtime, memory, sharedMemory: runtime.sharedMemory, budget }
}
/** A program whose memory may have so many bytes, and begins with `first` of them. */
const planOf = (
  kind: "shared" | "private",
  size: number,
  first: number = PAGE_BYTES,
): ProcessPlan => ({
  pid: 1,
  executable: "/bin/x",
  guest: {
    kind: "declared",
    memories: [
      {
        kind,
        initialPages: pages(first / PAGE_BYTES),
        maximumPages: pages(size / PAGE_BYTES),
        origin: kind === "shared" ? "imported" : "defined",
      },
    ],
  },
  group: GroupPlan.NONE,
  connection: true,
  controls: true,
})

test("a page that says nothing about its memory has no limit", () => {
  const { runtime } = makeRuntime({})
  endLater(runtime)
  const { platform, budgetBytes, availableBytes } = runtime.sharedMemory.snapshot()
  expect(platform).toEqual({ kind: "unbounded", source: "default" })
  expect([budgetBytes, availableBytes]).toEqual([null, null])
  expect(runtime.sharedMemory.check(planOf("shared", MIB))).toEqual({ kind: "admitted" })
})
test("the count has what was made, and what is left of the limit", () => {
  const { memory, sharedMemory, budget } = boundedTo(10 * MIB)
  const before = sharedMemory.snapshot()
  memory.add(3 * MIB)
  const after = sharedMemory.snapshot()
  expect(after.budgetBytes).toBe(budget)
  expect(after.reservedBytes - before.reservedBytes).toBe(3 * MIB)
  expect(before.availableBytes! - after.availableBytes!).toBe(3 * MIB)
  expect(after.holders).toHaveLength(before.holders.length + 1)
  // Who has asked keeps what it was told.
  expect(before.reservedBytes).toBe(after.reservedBytes - 3 * MIB)
})
test("a fixed-buffer-only budget also excludes shared Wasm in a program check", () => {
  const { sharedMemory } = boundedTo(PAGE_BYTES, { ...ALL_KINDS, sharedMemory: false })
  expect(sharedMemory.check(planOf("shared", MIB))).toEqual({ kind: "admitted" })
  expect(sharedMemory.check(planOf("private", MIB)).kind).toBe("refused")
})
test("a program with threads fits when the memory does that the kernel makes for it, and not the declared one", () => {
  const exact = boundedTo(THREADS_MEMORY)
  expect(exact.sharedMemory.check(planOf("shared", MIB))).toEqual({ kind: "admitted" })
  exact.memory.add(1)
  const answer = exact.sharedMemory.check(planOf("shared", MIB))
  if (answer.kind !== "refused") throw new Error("it has no room")
  expect(answer.error).toBeInstanceOf(SharedMemoryAdmissionError)
  expect(answer.error.code).toBe("ENOMEM")
  expect(answer.error.refusal).toMatchObject({
    kind: "budget",
    requested: THREADS_MEMORY,
    available: THREADS_MEMORY - 1,
    budget: exact.budget,
  })
})
test.each([
  [256, 1024, 256],
  [512, 1024, 1024],
  [1024, 4096, 3840],
])("one that begins with %d MiB and declares %d counts with %d", (first, declared, counts) => {
  const { memory, sharedMemory } = boundedTo(reservedFor(counts * MIB))
  const plan = planOf("shared", declared * MIB, first * MIB)
  expect(sharedMemory.check(plan)).toEqual({ kind: "admitted" })
  memory.add(1)
  expect(sharedMemory.check(plan)).toMatchObject({
    kind: "refused",
    error: { refusal: { requested: reservedFor(counts * MIB) } },
  })
})
test("a program with a memory of its own fits when that does, and nothing else is asked for", () => {
  const { sharedMemory } = boundedTo(2 * MIB)
  expect(sharedMemory.check(planOf("private", 2 * MIB)).kind).toBe("admitted")
  expect(sharedMemory.check(planOf("private", 3 * MIB)).kind).toBe("refused")
})
test("a program that doesn't say what it needs is refused where there is a limit", () => {
  const { sharedMemory } = boundedTo(MIB)
  const answer = sharedMemory.check({ ...planOf("shared", MIB), guest: { kind: "undeclared" } })
  if (answer.kind !== "refused") throw new Error("nobody knows what it needs")
  expect(answer.error.refusal).toEqual({
    kind: "configuration",
    configuration: "undeclared-module-memory",
  })
})
test("asking changes neither the count nor the plan", () => {
  const { sharedMemory } = boundedTo(THREADS_MEMORY)
  const before = sharedMemory.snapshot()
  const plan = Object.freeze(planOf("shared", MIB))
  const copy = structuredClone(plan)
  for (let i = 0; i < 3; i++) sharedMemory.check(plan)
  expect(plan).toEqual(copy)
  expect(sharedMemory.snapshot()).toEqual(before)
})
test("after the end no program would start, but the count goes on until the Workers are gone", async () => {
  const { runtime, memory, sharedMemory } = boundedTo(MIB)
  const before = sharedMemory.snapshot().reservedBytes
  memory.add(1000)
  await runtime.dispose()
  expect(() => sharedMemory.check(planOf("private", 0))).toThrow("Runtime is disposed")
  expect(sharedMemory.snapshot().reservedBytes).toBe(before + 1000)
  memory.end()
  expect(sharedMemory.snapshot().reservedBytes).toBe(before)
})
