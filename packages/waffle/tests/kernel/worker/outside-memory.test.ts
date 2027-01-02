/** Programs that no compiler made: what the page counts for them is what they have, also while they are read and compiled. */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { afterAll, expect, test } from "bun:test"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { admitted } from "../../../kernel/worker/admission/admitted.ts"
import { ENOMEM } from "../../../kernel/abi/wire.ts"
import type { Admission } from "../../../kernel/worker/compile.ts"
import { ENV, run, sh } from "./driver.ts"
import { EMPTY_TABLE, ENTRY_BYTES, MOST_ENTRIES } from "../../../kernel/worker/long-work.ts"
import {
  type Held,
  MemoryBudget,
  type MemoryLimits,
} from "../../../kernel/worker/instances/memory-budget.ts"
import { type Image, PAGE, Program } from "../../../kernel/worker/program.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { HEADER_BYTES, I32, Kind, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { bootReleased } from "../check.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import { NONE } from "../../../kernel/tables/layout.ts"
import { KernelError } from "../../../kernel/tables/kernel-error.ts"
import { giveMemory, countPages } from "../given-memory.ts"
import { testReleased } from "../program-tests.ts"
import { chooseForFile, resize, sceneOf } from "../scene.ts"
import { makeWorld } from "../world.ts"
import {
  build,
  call,
  constant,
  DROP,
  global,
  memoryAt,
  padded,
  type Shape,
  withMemory,
} from "./module.ts"
import { meeting, threaded } from "./threaded.ts"

await chooseForFile(afterAll)

type Bytes = Uint8Array<ArrayBuffer>
const MIB = 1 << 20
const LIMITS: MemoryLimits = { pages: 6144, spare: 2048, small: 256, shared: 1024 }
const MANY = 100_000
const SHARED = 3

const YIELD = {
  module: "wasi_snapshot_preview1",
  name: "sched_yield",
  params: [],
  results: [I32],
}
const SHAPES: Readonly<Record<string, Shape>> = {
  "one of each section": {
    imports: [YIELD],
    functions: [
      { export: "_start", locals: [I32], code: [Op.BLOCK, VOID].concat(call(0), DROP, Op.END) },
      { params: [I32], results: [I32], code: [Op.LOCAL_GET, 0].concat(Op.MEMORY_GROW, 0) },
    ],
    pages: 40,
    most: 200,
    table: 3,
    elements: [1],
    globals: [global(7)],
    data: [{ at: 1024, bytes: new Uint8Array([1, 2, 3]) }],
    exports: [["other", Kind.GLOBAL, 0]],
  },
  "data without an address": {
    functions: [{ export: "_start", code: [] }],
    pages: 300,
    data: [{ bytes: new Uint8Array([1, 2]) }, { at: 8, bytes: new Uint8Array([3]) }],
  },
}
/** How many pages the kernel believes that a program begins with, how many it has, and how many it may have. */
function pagesOf(source: Bytes): readonly [number, number, number | undefined] {
  const prepared = admitted(source, rewriteInterruptsOwned, false)
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {}
  for (const { module: from, name } of WebAssembly.Module.imports(
    new WebAssembly.Module(prepared.bytes),
  ))
    (imports[from] ??= {})[name] = () => 0
  // The engine takes only a memory that has the maximum of the import too.
  const { memory } = withMemory(prepared, imports).exports
  const pages = (memory as WebAssembly.Memory).buffer.byteLength / PAGE
  return [prepared.first.pages, pages, prepared.outside?.maximum]
}

for (const [name, shape] of Object.entries(SHAPES))
  test(`it knows how large a memory is however the module writes its numbers: ${name}`, () => {
    const source = build(shape)
    const wrong: string[] = []
    let valid = 0
    for (let at = HEADER_BYTES; at < source.length; at++) {
      const bytes = padded(source, at)
      if (!bytes || !WebAssembly.validate(bytes)) continue
      valid++
      const [believed, has, most] = pagesOf(bytes)
      if (believed !== shape.pages || has !== shape.pages || most !== shape.most)
        wrong.push(`byte ${at}: believes ${believed}, has ${has}, may have ${most}`)
    }
    expect(wrong).toEqual([])
    expect(valid).toBeGreaterThan(10)
  })
test("a program that brings a shared memory does not start, however it writes that", () => {
  const source = build(SHAPES["one of each section"]!)
  const twice = padded(source, memoryAt(source))!
  source[memoryAt(source) + 1] = SHARED
  twice[memoryAt(twice) + 2] = SHARED
  for (const bytes of [source, twice]) {
    expect(WebAssembly.validate(bytes)).toBe(true)
    expect(() => pagesOf(bytes)).toThrow("a shared memory")
  }
})
test("a program may have as much data in pieces as an engine lets it", () => {
  const data = Array.from({ length: MANY }, (_, at) => ({ at, bytes: new Uint8Array([at]) }))
  const source = build({ functions: [{ export: "_start", code: [] }], pages: 2, data })
  const { first } = admitted(source, rewriteInterruptsOwned, false)
  expect([first.from, first.length >= MANY]).toEqual([0, true])
  expect(first.bytes.subarray(0, MANY)).toEqual(Uint8Array.from({ length: MANY }, (_, at) => at))
})

const HALF = MOST_ENTRIES / 2
const FULL_PAGES = (MOST_ENTRIES * ENTRY_BYTES) / PAGE
const KINDS: Readonly<Record<string, (more: Partial<Shape>) => Bytes>> = {
  "a memory of its own": (more) =>
    build({ functions: [{ code: [], export: "_start" }], pages: 1, ...more }),
  threads: (more) => threaded({ main: [], thread: [], ...more }),
}
for (const [name, make] of Object.entries(KINDS))
  test(`all tables of a program with ${name} have one limit together`, () => {
    const pagesFor = (table: number, ...moreTables: readonly number[]): number =>
      admitted(make({ table, moreTables }), rewriteInterruptsOwned, false).tables
    expect(pagesFor(1000)).toBe(1)
    expect(pagesFor(HALF, HALF - 2 * EMPTY_TABLE)).toBe(FULL_PAGES)
    expect(() => pagesFor(HALF, HALF)).toThrow("too large")
    const empty = Array<number>(MOST_ENTRIES / EMPTY_TABLE).fill(0)
    expect(() => pagesFor(0, ...empty)).toThrow("too large")
  })
test("a program with more sections than any compiler writes is refused", () => {
  const admit = (count: number): unknown =>
    admitted(
      ends({ customs: Array.from({ length: count }, () => ["", new Uint8Array(0)] as const) }),
      rewriteInterruptsOwned,
      false,
    )
  expect(admit(900)).toBeDefined()
  expect(() => admit(1000)).toThrow("too many sections")
})
test("what is no module is refused, wherever its numbers end", () => {
  const header = Array.from(ends({}).subarray(0, HEADER_BYTES))
  const ON = 0x80
  for (const rest of [
    [1],
    [1, ON],
    [0, ON, ON, ON, ON, ON, ON, ON],
    [0, 0xff, 0xff, 0xff, 0xff, 0xf],
  ])
    expect(() =>
      admitted(new Uint8Array(header.concat(rest)), rewriteInterruptsOwned, false),
    ).toThrow("not a valid module")
})
test("a program that calls a function it does not have is refused, although the kernel adds some", () => {
  const code = constant(1).concat(call(2), DROP)
  expect(() =>
    admitted(build({ functions: [{ code, export: "_start" }] }), rewriteInterruptsOwned, false),
  ).toThrow("not a valid module")
})

/** `share` gives a program with threads a memory with so many pages. */
const budget = (checked: boolean) => {
  const { kernel, tasks } = makeWorld()
  const limited = new MemoryBudget(kernel, () => {}, LIMITS, checked)
  const share = (pages: number): number => giveMemory(kernel, tasks[0]!.slot, pages, pages)
  return { kernel, budget: limited, share }
}
/** Answers how many pages the programs have, and how many memories. */
const heldIn = (kernel: WorkerKernel) => (): readonly number[] => [
  kernel.memoryHeld(),
  kernel.memoriesHeld(),
]
const ofPages = (pages: number): Program => {
  const program = new Program("pages", NONE)
  program.first = { ...program.first, pages }
  return program
}
/** An instance of which only the size counts. */
const withPages = (pages: number): Image =>
  ({ place: { guest: { all: { length: pages * PAGE } } } }) as unknown as Image
test("an instance whose memory is not as large as it was counted is not used", () => {
  const { kernel, budget: counted } = budget(false)
  const held = heldIn(kernel)
  expect(() => counted.made(ofPages(1), () => withPages(8192))).toThrow(WebAssembly.CompileError)
  expect(held()).toEqual([0, 0])
  counted.made(ofPages(9), () => withPages(9))
  expect(held()).toEqual([9, 1])
  counted.gone(9)
  expect(held()).toEqual([0, 0])
})
test("an empty memory counts until its program is gone, and there is none without room", () => {
  const { kernel, budget: counted, share } = budget(true)
  const held = heldIn(kernel)
  const memory = counted.empty(100, 1)!
  expect(held()).toEqual([1, 1])
  expect(counted.empty(100, 1)).toBeUndefined()
  counted.madeIn(memory, ofPages(5), () => withPages(5))
  expect([held(), memory.buffer.byteLength / PAGE]).toEqual([[5, 1], 5])
  counted.gone(5)
  // An engine makes none that may grow so far.
  expect(counted.empty(PAGE + 1, 1)).toBeUndefined()
  // Those of programs with threads have taken everything.
  share(LIMITS.pages)
  expect(counted.empty(100, 1)).toBeUndefined()
  expect(held()).toEqual([0, 0])
})
test("without room no memory is made", () => {
  const { kernel, budget: counted } = budget(true)
  let made = 0
  const make = (): Image => withPages(++made)
  expect(() => counted.made(ofPages(LIMITS.pages), make)).toThrow(RangeError)
  expect([made, kernel.memoryHeld()]).toEqual([0, 0])
})
test("a memory that another program has left counts once, and no more when nothing begins in it", () => {
  const { kernel, budget: counted } = budget(true)
  const held = heldIn(kernel)
  const left = (): WebAssembly.Memory => {
    counted.made(ofPages(4), () => withPages(4))
    return new WebAssembly.Memory({ initial: 4, maximum: 100 })
  }
  const memory = left()
  counted.madeIn(memory, ofPages(6), () => withPages(6))
  expect([held(), memory.buffer.byteLength / PAGE]).toEqual([[6, 1], 6])
  counted.gone(6)
  const fails = (): Image => {
    throw new WebAssembly.LinkError("no instance")
  }
  expect(() => counted.madeIn(left(), ofPages(6), fails)).toThrow("no instance")
  expect(held()).toEqual([0, 0])
  expect(() => counted.madeIn(left(), ofPages(LIMITS.pages), fails)).toThrow("no memory left")
  expect(held()).toEqual([0, 0])
})
/** An instance with a real memory, which counts. The engine may let it have less than the program says. */
function growing(counted: MemoryBudget, initial: number, maximum: number, most = maximum) {
  const memory = new WebAssembly.Memory({ initial, maximum: most })
  const program = ofPages(initial)
  program.outside = { initial, maximum }
  const guest = {
    get all(): Uint8Array {
      return new Uint8Array(memory.buffer)
    },
  }
  const image = { program, memory, place: { guest } } as unknown as Image
  counted.made(program, () => image)
  const has = (): number => memory.buffer.byteLength / PAGE
  /** Answers how often it has grown until it had so many pages, one after the other. */
  const growTo = (pages: number): number => {
    let steps = 0
    for (let need = has() + 1; need <= pages; need++) {
      if (need <= has()) continue
      expect(counted.grow(image, need - has())).toBe(true)
      steps++
    }
    return steps
  }
  return { has, growTo, grow: (missing: number) => counted.grow(image, missing) }
}
test("a memory that grows by single pages reaches its maximum in few steps, and all of it counts", () => {
  const { kernel, budget: counted } = budget(true)
  const { has, growTo, grow } = growing(counted, 4, 1000)
  expect(growTo(1000)).toBeLessThan(20)
  expect([has(), kernel.memoryHeld()]).toEqual([1000, 1000])
  expect(grow(1)).toBe(false)
  expect(kernel.memoryHeld()).toBe(1000)
})
test("what the engine refuses ahead counts no more, and the program still grows in few steps", () => {
  const { kernel, budget: counted } = budget(true)
  const { has, growTo, grow } = growing(counted, 4, 1000, 500)
  expect(growTo(500)).toBeLessThan(30)
  expect([has(), kernel.memoryHeld()]).toEqual([500, 500])
  expect(grow(1)).toBe(false)
  expect(kernel.memoryHeld()).toBe(500)
})
test("so does one for which the page has less room than its maximum", () => {
  const { kernel, budget: counted, share } = budget(true)
  const room = 700
  share(LIMITS.pages - LIMITS.spare - room)
  const { has, growTo, grow } = growing(counted, 4, 1000)
  expect(growTo(room)).toBeLessThan(30)
  expect([has(), kernel.memoryHeld()]).toEqual([room, room])
  expect(grow(1)).toBe(false)
  expect(kernel.memoryHeld()).toBe(room)
})
test("a jump leaves others half of the room that the page has", () => {
  const { budget: counted, share } = budget(true)
  const { has, grow } = growing(counted, 4, 6000)
  expect(grow(600)).toBe(true)
  const free = 800
  share(LIMITS.pages - LIMITS.spare - has() - free)
  const before = has()
  expect(grow(1)).toBe(true)
  const jump = has() - before
  expect(jump).toBeGreaterThan(free / 8)
  expect(jump).toBeLessThanOrEqual(free / 2)
  // Another program needs half of it at that moment.
  counted.made(ofPages(free / 2), () => withPages(free / 2))
})
test("the checked build notices when a Worker gives back more than it had", () => {
  const { budget: counted } = budget(true)
  counted.count(3)
  counted.count(-3)
  expect(() => counted.count(-1)).toThrow("have -1 pages")
})
test("what is held for a file counts until it is given back once", () => {
  const { kernel, budget: counted } = budget(true)
  const hold = (bytes: number) => counted.hold(makeTask(0, 1), { rounds: undefined }, bytes)
  const held = hold(1000 * PAGE + 1) as Held
  expect(kernel.memoryHeld()).toBe(1000)
  expect(hold(LIMITS.pages * PAGE)).toBe(-ENOMEM)
  held.back()
  held.back()
  expect(kernel.memoryHeld()).toBe(0)
})

const KILLED = 137
const EXIT = {
  module: "wasi_snapshot_preview1",
  name: "proc_exit",
  params: [I32],
  results: [],
}
const ends = (more: Partial<Shape>): Bytes =>
  build({
    imports: [EXIT],
    functions: [{ code: constant(0).concat(call(0)), export: "_start" }],
    ...more,
  })
async function withFiles(
  memory: MemoryLimits,
  files: Readonly<Record<string, Bytes>>,
  more?: Parameters<typeof bootReleased>[0],
): Promise<SuspendHost> {
  const host = await bootReleased({ memory, checked: true, diagnostic: () => {}, ...more })
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  for (const [name, bytes] of Object.entries(files)) root.put(`/work/${name}`, bytes, 0o755)
  return host
}
const started = async (host: SuspendHost, name: string): Promise<string> =>
  (await sh(host, `/work/${name} 2>&1; echo $?`)).out
/** Once nothing runs, only the instances that are kept count. */
const isRight = ({ kernel, slots }: SuspendHost): void =>
  expect(kernel.memoryHeld()).toBe(slots.held)

testReleased(
  "a program gives back what was counted for it, however it writes the size of its memory",
  async () => {
    const usual = ends({ pages: 1000 })
    const host = await withFiles(LIMITS, { usual, other: padded(usual, memoryAt(usual))! })
    for (const name of ["usual", "other", "other", "usual"]) {
      expect(await started(host, name)).toBe("0\n")
      isRight(host)
    }
  },
  60_000,
)
testReleased("a program gets its memory only when the page has counted it", async () => {
  const memory = { ...LIMITS, spare: 0 }
  const host = await bootReleased({ memory, checked: true })
  // The version query fits in the initial pages. Loading the terminal description can grow memory.
  const clear = () =>
    run(host, { argv: ["/usr/bin/clear", "-V"], env: ENV, cwd: "/work", stdout() {}, stderr() {} })
  /** Whoever starts it hears that there is no memory. Nothing of it has run then. */
  const isRefused = async (): Promise<void> => {
    const why: unknown = await clear().catch((error: unknown) => error)
    expect(why).toBeInstanceOf(KernelError)
    expect(why).toMatchObject({ errno: ENOMEM })
  }
  expect(await clear()).toEqual({ code: 0, signal: 0 })
  const { slots } = host
  // The checked build compares a kept instance with one that nobody runs, and makes that one only once. So it is there from here on,
  // whether the Worker has already tidied by itself or not.
  slots.tidy()
  const compared = slots.counts.checked
  expect(compared).toBeGreaterThan(0)
  const program = host.programs.of(host.image.entries.findIndex(({ name }) => name === "clear"))
  const { initial, maximum } = program.outside!
  let made = 0
  program.outside = {
    // Only who makes a memory asks for its size.
    get initial() {
      made++
      return initial
    },
    maximum,
  }
  slots.makeRoom()
  // That can never be enough, so nobody is asked for room.
  memory.pages = initial - 1
  await isRefused()
  expect(host.counters.starved).toBe(0)
  memory.pages = initial
  // Another program has one of these pages, and keeps it.
  countPages(host.kernel, 1)
  await isRefused()
  expect(host.counters.starved).toBeGreaterThan(0)
  countPages(host.kernel, -1)
  expect(made).toBe(0)
  isRight(host)
  expect(await clear()).toEqual({ code: 0, signal: 0 })
  expect(made).toBe(1)
  slots.tidy()
  expect(slots.counts.checked).toBeGreaterThan(compared)
  expect(made).toBe(1)
  isRight(host)
})
testReleased(
  "the tables count once for threads that share and once per instance for those that cannot",
  async () => {
    const table = MOST_ENTRIES - EMPTY_TABLE
    const host = await withFiles(LIMITS, {
      own: ends({ table }),
      few: meeting(3, { table }),
      // The engine puts these into the memory with each instance, so the first thread needs two of them.
      filled: meeting(3, { table, data: [{ at: 64, bytes: Uint8Array.of(1) }] }),
      many: meeting(LIMITS.pages / FULL_PAGES, { table }),
      exclusive: meeting(LIMITS.pages / FULL_PAGES, {
        table,
        data: [{ at: 64, bytes: Uint8Array.of(1) }],
      }),
    })
    const { kernel, slots } = host
    expect(await started(host, "own")).toBe("0\n")
    isRight(host)
    expect(slots.held).toBeGreaterThan(FULL_PAGES)
    expect(await started(host, "few")).toBe("0\n")
    expect(kernel.memoryHeld()).toBe(slots.held + FULL_PAGES)
    for (const [name, status] of [
      ["filled", 0],
      ["many", 0],
      ["exclusive", KILLED],
      ["few", 0],
    ] as const) {
      expect(await started(host, name)).toEndWith(`${status}\n`)
      slots.makeRoom()
      expect(kernel.memoryHeld()).toBe(0)
    }
  },
  60_000,
)
testReleased(
  "a Worker keeps only some instances of programs with threads, and the tables of the others count no more",
  async () => {
    const programs = Array.from({ length: 16 }, (_, mark) => `threads${mark}`)
    const host = await withFiles(
      LIMITS,
      Object.fromEntries(
        programs.map((name, mark) => [
          name,
          meeting(1, { table: MANY, customs: [["mark", Uint8Array.of(mark)]] }),
        ]),
      ),
    )
    const { kernel, shared, slots } = host
    const counted: number[] = []
    for (const name of programs) {
      expect(await started(host, name)).toBe("0\n")
      counted.push(kernel.memoryHeld() - slots.held)
    }
    const [one, all] = [counted[0]!, counted.at(-1)!]
    expect(one).toBeGreaterThan(0)
    expect(shared.counts.made).toBe(programs.length)
    expect(all).toBeLessThan(one * programs.length)
    slots.makeRoom()
    expect(kernel.memoryHeld()).toBe(0)
  },
  60_000,
)
testReleased(
  "a program that begins in the memory of another one has only its own tables",
  async () => {
    const table = MOST_ENTRIES - EMPTY_TABLE
    const host = await withFiles(
      LIMITS,
      { first: ends({ table }), next: ends({ table, pages: 3 }), last: ends({ pages: 5 }) },
      {
        // Otherwise the first few would each get a memory of their own.
        kept: { slots: 12, pages: 480, grown: 32, own: 0 },
      },
    )
    const { kernel, slots } = host
    for (const name of ["first", "next", "last"]) {
      const { passedOn } = slots.counts
      expect(await started(host, name)).toBe("0\n")
      expect([name, slots.counts.passedOn > passedOn]).toEqual([name, name !== "first"])
      isRight(host)
    }
    slots.makeRoom()
    expect(kernel.memoryHeld()).toBe(0)
  },
  60_000,
)
const NO_ROOM = "Out of memory"
testReleased(
  "a file that is longer than any engine compiles, or than there is room for, is not read",
  async () => {
    const empty = ends({}).slice(0, HEADER_BYTES)
    // There is room for this one.
    const large = await withFiles(
      { pages: 1 << 17, spare: 256, small: 256, shared: 1024 },
      { huge: empty },
    )
    resize(await sceneOf(large), "/work/huge", 1024 * MIB + 1)
    expect(await started(large, "huge")).toContain(NO_ROOM)
    isRight(large)

    const small = await withFiles(LIMITS, { sparse: empty })
    resize(await sceneOf(small), "/work/sparse", 700 * MIB)
    expect(await started(small, "sparse")).toContain(NO_ROOM)
    isRight(small)
  },
  60_000,
)
testReleased(
  "the bytes of a program count while it is compiled, and no longer",
  async () => {
    const good = ends({ customs: [["filler", new Uint8Array(4 * MIB)]] })
    const bad = good.slice()
    bad[HEADER_BYTES] = 0xff
    const held: number[] = []
    const away: Admission["away"] = async (source, checked) => {
      held.push(host.kernel.memoryHeld() - host.slots.held)
      return admitted(source, rewriteInterruptsOwned, checked)
    }
    const host = await withFiles(LIMITS, { good, bad }, { away })
    expect(await started(host, "good")).toBe("0\n")
    isRight(host)
    expect(await started(host, "bad")).not.toBe("0\n")
    isRight(host)
    expect(held.length).toBe(2)
    for (const pages of held) expect(pages).toBeGreaterThanOrEqual((4 * MIB) / PAGE)
  },
  60_000,
)
