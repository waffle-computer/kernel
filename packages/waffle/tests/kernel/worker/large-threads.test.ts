/** A program with threads that begins with more than 256 MiB may have what it declares. All others share the usual memories. */
import { giveMemory, memoryCalls } from "../given-memory.ts"
import { afterEach, expect, spyOn } from "bun:test"
import { Op } from "../../../kernel/worker/wasm-code.ts"
import { sh } from "./driver.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { packedIn, versionProblem } from "../../../kernel/worker/packed.ts"
import { PAGE } from "../../../kernel/worker/program.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { makeMemory } from "../../../kernel/worker/shared-images.ts"
import {
  PROGRAM_MAX_MEMORY_PAGES as USUAL,
  SHARED_MEMORY_MAX_PAGES,
} from "../../../memory/shared-memory-limits.ts"
import { bootReleased, pageFor } from "../check.ts"
import { brokenRules } from "../audit/rules.ts"
import { MemoryState } from "../../../kernel/tables/layout.ts"
import { packed } from "../packed.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { call, constant } from "./module.ts"
import {
  goesOnAs,
  growsShared,
  joiningAt,
  LEFT,
  readsFar,
  threaded,
  writesFar,
} from "./threaded.ts"

const STEP = 1024
const FIRST = USUAL + 1
const MOST = 2 * USUAL
const LARGE = { pages: FIRST, most: MOST }
/** How often a program can grow by `STEP`. */
const stepsFrom = (first: number, most: number): number => Math.floor((most - first) / STEP)
/** The shell has heard that there is no memory. */
const NOT_STARTED = 126
/** The shell takes what is no program for a script, and that has no line that it understands. */
const NO_PROGRAM = 2
/** Nobody could hear any more that there is no memory. */
const KILLED = 137
/** When a Worker hears of a memory. It asks for longer than that. */
const NEWS_MS = 50

const ends: (() => void)[] = []
afterEach(() => {
  for (const end of ends.splice(0)) end()
})
type Programs = Readonly<Record<string, Uint8Array<ArrayBuffer>>>
async function hostWith(programs: Programs, more: Parameters<typeof bootReleased>[0] = {}) {
  const said: string[] = []
  const host = await bootReleased({ diagnostic: (text) => void said.push(text), ...more })
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  for (const [name, bytes] of Object.entries(programs)) root.put(`/work/${name}`, bytes, 0o755)
  const run = async (name: string): Promise<number> => (await sh(host, `/work/${name}`)).status
  return { host, run, said }
}
/** What programs may have in each shared memory that there is. */
const mosts = ({ shared, kernel }: SuspendHost): number[] =>
  Array.from({ length: shared.counts.memories }, (_, number) => {
    expect(kernel.memoryAt(number).state).toBe(MemoryState.Free)
    return shared.get(number).most
  })
/** From now on the engine makes no shared memory that may have more than `most` pages. */
function refuseAbove(most: number): void {
  const Real = WebAssembly.Memory
  const memory = spyOn(WebAssembly, "Memory").mockImplementation(((
    given: WebAssembly.MemoryDescriptor,
  ) => {
    if (given.shared && given.maximum! > reservedFor(most)) throw new RangeError("Out of memory")
    return new Real(given)
  }) as never)
  ends.push(() => memory.mockRestore())
}

testReleased("only a program that begins with more than 256 MiB gets more", async () => {
  const { host, run } = await hostWith({
    small: growsShared(STEP, { most: MOST }),
    // With 256 MiB at the start there is no sign that it needs more.
    full: growsShared(STEP, { pages: USUAL, most: MOST }),
    large: growsShared(STEP, LARGE),
  })
  expect(await run("small")).toBe(stepsFrom(1, USUAL))
  expect(await run("full")).toBe(0)
  expect(await run("large")).toBe(stepsFrom(FIRST, MOST))
  expect(mosts(host)).toEqual([USUAL, MOST])
  // Each gets the memory of its own kind again.
  expect(await run("small")).toBe(stepsFrom(1, USUAL))
  expect(await run("large")).toBe(stepsFrom(FIRST, MOST))
  expect(mosts(host)).toEqual([USUAL, MOST])
  expect(brokenRules(host.kernel, host.files)).toEqual([])
})
testReleased("the build leaves in a packed program what it had declared", async () => {
  const declared = { pages: FIRST, most: SHARED_MEMORY_MAX_PAGES + STEP }
  const large = (await packed("large", growsShared(STEP, LARGE))).bytes
  expect(packedIn(large).first).toMatchObject({ pages: FIRST, most: MOST })
  const all = (await packed("all", growsShared(STEP, declared))).bytes
  expect(packedIn(all).first.most).toBe(SHARED_MEMORY_MAX_PAGES)
  const small = (await packed("small", growsShared(STEP))).bytes
  expect(Object.keys(packedIn(small).first)).toEqual(["pages", "from", "length"])
})
testReleased(
  "one from tools that left that out is refused, and the reason says what to do",
  async () => {
    const { bytes } = await packed("large", growsShared(STEP, LARGE))
    const text = Buffer.from(bytes).toString("latin1").replace('"most":', '"else":')
    const older = new Uint8Array(Buffer.from(text, "latin1"))
    expect(versionProblem(packedIn(bytes))).toBeUndefined()
    expect(versionProblem(packedIn(older))).toMatch(/^begins with 4097 pages .* Build it again/)
  },
)
testReleased("one that begins with more than 3.75 GiB does not start", async () => {
  const pages = SHARED_MEMORY_MAX_PAGES + 1
  const huge = growsShared(STEP, { pages, most: pages })
  await expect(packed("huge", huge)).rejects.toThrow(`memory that begins with ${pages} pages`)
  const { host, run } = await hostWith({ huge })
  expect(await run("huge")).toBe(NO_PROGRAM)
  expect(mosts(host)).toEqual([])
})
testReleased("a large program finds nothing that the one before has left", async () => {
  const { host, run } = await hostWith({
    writes: writesFar(LARGE),
    reads: readsFar(LARGE),
  })
  expect(await run("reads")).toBe(0)
  expect(await run("writes")).toBe(0)
  expect(await run("reads")).not.toBe(LEFT)
  expect(await run("reads")).toBe(0)
  expect(mosts(host)).toEqual([MOST])
})
testReleased.each([2 ** 15 + 1, SHARED_MEMORY_MAX_PAGES - 1])(
  "threads wait and wake each other above 2 GiB, in page %d",
  async (last) => {
    const threads = 3
    const more = { pages: FIRST, most: SHARED_MEMORY_MAX_PAGES }
    const { run } = await hostWith({
      joins: joiningAt(last * PAGE, last + 1 - FIRST, threads, more),
    })
    expect(await run("joins")).toBe((threads * (threads + 1)) / 2)
  },
)
testReleased("without room for its most it gets what it begins with", async () => {
  const { host, run, said } = await hostWith({
    large: growsShared(STEP, LARGE),
    less: growsShared(STEP, { ...LARGE, most: MOST - STEP }),
    more: growsShared(STEP, { pages: FIRST + 1, most: MOST }),
  })
  refuseAbove(MOST - 1)
  expect(await run("large")).toBe(0)
  expect(mosts(host)).toEqual([FIRST])
  expect(said.join("")).toContain(` gets ${FIRST} of ${MOST} pages: RangeError`)
  const { length } = said
  // That memory will do for the next start, and is told of once.
  expect(await run("large")).toBe(0)
  expect(mosts(host)).toEqual([FIRST])
  expect(said).toHaveLength(length)
  // Another program gets one of its own where there is room, and that one will do for whoever needs more than the first has.
  expect(await run("less")).toBe(stepsFrom(FIRST, MOST - STEP))
  expect(mosts(host)).toEqual([FIRST, MOST - STEP])
  expect(await run("more")).toBe(stepsFrom(FIRST + 1, MOST - STEP))
  expect(mosts(host)).toEqual([FIRST, MOST - STEP])
})
testReleased("a start asks for nothing between its most and what it begins with", async () => {
  const most = 2 * MOST
  const { host, run, said } = await hostWith({ large: growsShared(STEP, { ...LARGE, most }) })
  refuseAbove(MOST)
  expect(await run("large")).toBe(0)
  expect(mosts(host)).toEqual([FIRST])
  expect(said.join("")).toContain(` gets ${FIRST} of ${most} pages: RangeError`)
})
testReleased("when there is not even room for that, it does not start, and others do", async () => {
  const { host, run, said } = await hostWith({
    large: growsShared(STEP, LARGE),
    small: growsShared(STEP),
  })
  refuseAbove(USUAL)
  // Only the Worker that starts it asks the browser, and the program before is gone by then.
  expect(await run("large")).toBe(KILLED)
  expect(said.join("")).toMatch(/^no instance of .*: RangeError: Out of memory\n$/)
  expect(await run("small")).toBe(stepsFrom(1, USUAL))
  expect(mosts(host)).toEqual([USUAL])
  expect(brokenRules(host.kernel, host.files)).toEqual([])
})

/** Only the page says how much room its shared memories have. */
function limitMemories({ files }: SuspendHost, pages: number): void {
  const { core } = pageFor(files)
  core!.limitMemories(pages)
}
/** A host on a page that has room for so many pages of shared memory. */
async function limitedTo(pages: number, programs: Programs) {
  const all = await hostWith(programs)
  const { kernel } = all.host
  limitMemories(all.host, pages)
  return { ...all, left: () => kernel.memoryLeft(reservedFor(0)) }
}
testReleased("no memory is made that the page has no room for", async () => {
  const room = reservedFor(FIRST) + reservedFor(USUAL)
  const programs = {
    large: growsShared(STEP, { ...LARGE, most: room + 1 }),
    small: growsShared(STEP),
  }
  const little = await limitedTo(room - 1, programs)
  expect(await little.run("large")).toBe(0)
  expect(mosts(little.host)).toEqual([FIRST])
  expect(little.left()).toBe(reservedFor(USUAL) - 1)
  // One page is missing. Nobody else has to give up something for that.
  expect(await little.run("small")).toBe(NOT_STARTED)
  expect(little.host.counters.starved).toBe(0)
  expect(await little.run("large")).toBe(0)
  const enough = await limitedTo(room, programs)
  expect(await enough.run("large")).toBe(0)
  expect(await enough.run("small")).toBe(stepsFrom(1, USUAL))
  expect(mosts(enough.host)).toEqual([FIRST, USUAL])
  const none = await limitedTo(reservedFor(FIRST) - 1, programs)
  expect(await none.run("large")).toBe(NOT_STARTED)
  expect(await none.run("small")).toBe(stepsFrom(1, USUAL))
  expect(mosts(none.host)).toEqual([USUAL])
})
testReleased("what the browser refuses does not count for the page", async () => {
  const { host, run, left } = await limitedTo(reservedFor(MOST), {
    large: growsShared(STEP, LARGE),
  })
  refuseAbove(MOST - 1)
  expect(await run("large")).toBe(0)
  expect(mosts(host)).toEqual([FIRST])
  expect(left()).toBe(reservedFor(MOST) - reservedFor(FIRST))
})
testReleased("a memory that another Worker has left is worth a short wait", async () => {
  const { host, run } = await hostWith({ small: growsShared(STEP) })
  const {
    kernel: other,
    tasks: [root],
  } = await sceneOf(host)
  const number = giveMemory(other, root!.slot, USUAL)
  memoryCalls(other).releaseMemory(root!.slot)
  expect(other.memoryAt(number).state).toBe(MemoryState.Free)
  limitMemories(host, 0)
  // Nobody tells of it, so the start fails in the end.
  expect(await run("small")).toBe(NOT_STARTED)
  const started = run("small")
  setTimeout(() => host.learnMemory({ number, memory: makeMemory(1, USUAL), most: USUAL }), NEWS_MS)
  expect(await started).toBe(stepsFrom(1, USUAL))
  expect(host.shared.counts.memories).toBe(0)
})

testReleased("a process gets the other kind of memory with its next program", async () => {
  const last = threaded({ main: constant(7).concat(call(0)), thread: [Op.UNREACHABLE] })
  const { host, run } = await hostWith({
    first: goesOnAs("/work/large"),
    large: goesOnAs("/work/last", LARGE),
    last,
  })
  expect(await run("first")).toBe(7)
  expect(mosts(host)).toEqual([USUAL, MOST])
  expect(await run("first")).toBe(7)
  expect(mosts(host)).toEqual([USUAL, MOST])
  expect(brokenRules(host.kernel, host.files)).toEqual([])
})
testReleased("its next program is refused while the old one can still hear it", async () => {
  // The status of `goesOnAs` is 1 when it is still there after its call.
  const { host, run } = await limitedTo(reservedFor(USUAL), {
    first: goesOnAs("/work/large"),
    large: growsShared(STEP, LARGE),
  })
  expect(await run("first")).toBe(1)
  expect(mosts(host)).toEqual([USUAL])
})
