/** How much a Worker keeps back for programs that it has given to others, until they have begun there. */
import { expect, test } from "bun:test"
import { PROGRAM_MAX_MEMORY_PAGES } from "../../../memory/shared-memory-limits.ts"
import { PAGE_LIMIT } from "../../../kernel/worker/first-memory.ts"
import type { Starter } from "../../../kernel/worker/instances/kept-back.ts"
import { type SlotLimits, Slots } from "../../../kernel/worker/instances/slots.ts"
import type { Image, Program } from "../../../kernel/worker/program.ts"

const MOST = 64
const PAGE = 1 << 16
/** Two processes whose programs go to other Workers, and one that starts a program here. */
const [FIRST, SECOND, HERE] = [1, 2, 3].map((home) => ({ home, pid: 100 + home })) as [
  Starter,
  Starter,
  Starter,
]
const programOf = (maximum: number, runs = 2): Program =>
  ({
    module: {},
    again: true,
    runs,
    tables: 0,
    first: { pages: 1, from: 0, bytes: new Uint8Array(1) },
    outside: { initial: 1, maximum },
  }) as Program
const program = programOf(MOST)
const noMemory = new RangeError("could not allocate memory")
/** What all memories here show. Real ones would have the engine collect garbage again and again. */
const { buffer } = new Uint8Array(PAGE)
const memoryHere = (): WebAssembly.Memory => ({ buffer }) as WebAssembly.Memory
/** A program in such a memory. It has written nothing, so nothing has to be cleared. */
const imageIn = (memory: WebAssembly.Memory, of: Program): Image => {
  const all = new Uint8Array(memory.buffer)
  const exports = { __waffle_reset: () => all.length / PAGE, __waffle_clear: () => {} }
  return {
    memory,
    program: of,
    place: { guest: { all } },
    exports,
    lenders: [],
    resetCopies: [],
  } as unknown as Image
}

function world(limits: Partial<SlotLimits> = {}) {
  const engine = { isFull: false, memories: 0 }
  const emptyFor = (): WebAssembly.Memory => {
    if (engine.isFull) throw noMemory
    engine.memories++
    return memoryHere()
  }
  const empty = (_: number | undefined, most: number) =>
    engine.memories < most && !engine.isFull ? emptyFor() : undefined
  const budget = {
    empty,
    emptyFor,
    count: () => {},
    gone: () => void engine.memories--,
    get memories() {
      return engine.memories
    },
  }
  const slots = new Slots(
    budget,
    { slots: 2, pages: 8, grown: 0, ...limits },
    undefined,
    undefined,
    () => true,
  )
  /** Those that have not begun yet. */
  const starting = new Set<Starter>()
  /** What `p` begins in, of all that is here. */
  const fromHere = (p: Starter, what: Program): Image | undefined => {
    const kept = slots.take(what, p)
    if (kept) return kept
    const memory = slots.takeMemory(what, p)
    return memory && imageIn(memory, what)
  }
  return {
    engine,
    slots,
    starting,
    fromHere,
    /** Gives the program of this process away. */
    send: (p: Starter, what = program): unknown => {
      const why = slots.keepBack(what, p, () => starting.has(p))
      if (why === undefined) starting.add(p)
      return why
    },
    /** A program begins here in what there is, or in a new memory. */
    begin: (p: Starter, what = program): Image => fromHere(p, what) ?? imageIn(emptyFor(), what),
  }
}

test("when the engine has no more, only those get something for which it was kept back", () => {
  const { engine, slots, send, begin } = world()
  slots.give(begin(HERE))
  slots.tidy()
  slots.take(program, HERE)
  expect(engine.memories).toBe(3)
  expect([send(FIRST), send(SECOND)]).toEqual([undefined, undefined])
  slots.tidy()
  expect(engine.memories).toBe(3)
  engine.isFull = true
  expect(slots.takeMemory(program, HERE)).toBeUndefined()
  expect(slots.takeMemory(program, FIRST)).toBeDefined()
  expect(slots.takeMemory(program, FIRST)).toBeUndefined()
  expect(slots.takeMemory(program, SECOND)).toBeDefined()
})
test("a program that begins here gets its own instance, and another memory is made for the one on its way", () => {
  const { engine, slots, send, begin } = world({ ahead: 0 })
  const image = begin(HERE)
  slots.give(image)
  expect(send(FIRST)).toBeUndefined()
  expect(engine.memories).toBe(1)
  expect(begin(HERE)).toBe(image)
  expect(engine.memories).toBe(2)
  engine.isFull = true
  expect(slots.takeMemory(program, FIRST)).toBeDefined()
})
test("the instance of another program goes only when the engine has no more", () => {
  const { engine, slots, send, begin } = world({ ahead: 0 })
  const image = begin(HERE)
  slots.give(image)
  const other = programOf(MOST)
  for (const isFull of [false, true]) {
    expect(send(FIRST, other)).toBeUndefined()
    engine.isFull = isFull
    expect(slots.takeMemory(other, FIRST)).toBeDefined()
    expect(slots.counts.passedOn).toBe(Number(isFull))
  }
  expect(slots.take(program, HERE)).toBeUndefined()
})
test("nothing is made while more is here than has to stay", () => {
  const { engine, slots, starting, send, begin } = world()
  const images = [begin(HERE), begin(FIRST)] as const
  for (const image of images) slots.give(image)
  for (const pid of [1, 2, 3, 4]) {
    const child = { ...SECOND, pid }
    send(child)
    expect(begin(HERE)).toBe(images[1])
    slots.give(images[1])
    starting.delete(child)
  }
  expect([engine.memories, slots.counts.ahead]).toEqual([2, 0])
})
test("it is free for others once the program has begun elsewhere", () => {
  const { engine, slots, starting, send, begin } = world({ ahead: 1 })
  begin(HERE)
  slots.tidy()
  send(FIRST)
  starting.delete(FIRST)
  expect(send(SECOND)).toBeUndefined()
  expect(engine.memories).toBe(2)
  starting.delete(SECOND)
  engine.isFull = true
  expect(slots.takeMemory(program, HERE)).toBeDefined()
})
test("it stays when somebody needs the room, and goes when nobody waits for it any more", () => {
  const { engine, slots, starting, send, begin } = world()
  slots.give(begin(HERE))
  slots.tidy()
  send(FIRST)
  slots.makeRoom()
  expect([engine.memories, slots.held]).toEqual([1, 1])
  starting.delete(FIRST)
  slots.makeRoom()
  expect([engine.memories, slots.held]).toEqual([0, 0])
})
test("a Worker that keeps none makes one, and gives it back when it has rested", () => {
  const { engine, slots, starting, send } = world({ own: 0 })
  expect(send(FIRST)).toBeUndefined()
  expect(engine.memories).toBe(1)
  slots.rest()
  expect(engine.memories).toBe(1)
  starting.delete(FIRST)
  // The next ones need no other.
  expect(send(SECOND)).toBeUndefined()
  starting.delete(SECOND)
  expect(engine.memories).toBe(1)
  slots.rest()
  expect([engine.memories, slots.held]).toEqual([0, 0])
})
test("it stays for the next program of a process whose last one has begun elsewhere", () => {
  const { engine, slots } = world({ own: 0 })
  for (const isStarting of [false, true])
    expect(slots.keepBack(program, FIRST, () => isStarting)).toBeUndefined()
  engine.isFull = true
  slots.makeRoom()
  expect(slots.takeMemory(program, FIRST)).toBeDefined()
})
test("when the engine has none either, that is the answer", () => {
  const { engine, slots, send } = world({ own: 0 })
  engine.isFull = true
  expect(send(FIRST)).toBe(noMemory)
  expect(slots.held).toBe(0)
})
test("for a program that nobody has compiled there is one as most programs ask for", () => {
  const { engine, slots, send } = world({ own: 0 })
  const unknown = { id: 1 } as Program
  expect(send(FIRST, unknown)).toBeUndefined()
  engine.isFull = true
  expect(slots.takeMemory(program, HERE)).toBeUndefined()
  const usual = programOf(PROGRAM_MAX_MEMORY_PAGES)
  expect(slots.takeMemory(usual, FIRST)).toBeDefined()
  engine.isFull = false
  // When it asks for something else, it finds nothing here.
  expect(send(SECOND, unknown)).toBeUndefined()
  expect(slots.takeMemory(program, SECOND)).toBeUndefined()
})
test("a program that starts one of another kind again and again needs one memory for all of them", () => {
  const { engine, slots, starting, send } = world({ own: 0 })
  for (const pid of [1, 2, 3, 4]) {
    const child = { ...FIRST, pid }
    expect(send(child, programOf(2 * MOST))).toBeUndefined()
    starting.delete(child)
    slots.tidy()
  }
  expect([slots.counts.ahead, engine.memories]).toEqual([1, 1])
})

/** Answers a whole number below `limit`, always the same ones for a seed. */
type Random = (limit: number) => number
function randomFrom(seed: number): Random {
  let state = seed
  return (limit) => {
    state = (Math.imul(state ^ (state >>> 15), 1 | state) + 0x6d2b79f5) | 0
    return ((state ^ (state >>> 14)) >>> 0) % limit
  }
}
const SEEDS = 150
const STEPS = 80
/** Whatever happens here between, and then all of those come back at once to an engine that has nothing. */
function anyOrder(random: Random): string | undefined {
  const { engine, slots, starting, send, begin, fromHere } = world({
    slots: random(4),
    pages: random(6),
    own: random(8),
    ahead: random(3),
  })
  const programs = [programOf(MOST), programOf(MOST, 1), programOf(2 * MOST)]
  const wanted = new Map<Starter, Program>()
  const running: Image[] = []
  let pid = 0
  const any = <T>(all: readonly T[]): T => all[random(all.length)]!
  const child = (): Starter => ({ home: random(5), pid: ++pid })
  const ends = (): void => {
    if (running.length > 0) slots.give(running.splice(random(running.length), 1)[0]!)
  }
  const starts = (): void => {
    const what = any(programs)
    const image = fromHere(child(), what) ?? (engine.isFull ? undefined : begin(child(), what))
    if (image) running.push(image)
  }
  const leaves = (): void => {
    const [p, what] = [child(), any(programs)]
    if (send(p, what) === undefined) wanted.set(p, what)
  }
  const begins = (): void => {
    if (wanted.size === 0) return
    const p = any(Array.from(wanted.keys()))
    wanted.delete(p)
    starting.delete(p)
  }
  const steps = [
    ends,
    starts,
    leaves,
    leaves,
    begins,
    () => slots.tidy(),
    () => slots.rest(),
    () => slots.makeRoom(),
    () => slots.dropEmpty(),
    () => void (engine.isFull = random(2) === 0),
  ]
  for (let step = 0; step < STEPS; step++) any(steps)()
  engine.isFull = true
  for (const [p, what] of wanted) {
    if (!fromHere(p, what))
      return `nothing for ${p.pid} of ${Array.from(wanted.keys(), (one) => one.pid)}`
    starting.delete(p)
  }
  for (const image of running) slots.give(image)
  slots.makeRoom()
  return slots.held === 0 ? undefined : `${slots.held} pages are left`
}
test.each([
  ["with 4 GiB is not kept, because nothing could clear it", PAGE_LIMIT, 0],
  ["with one page less is kept after it ran", PAGE_LIMIT - 1, PAGE_LIMIT - 1],
])("an instance %s", (_, pages, held) => {
  const { slots } = world()
  const begun = { ...program, first: { ...program.first, pages } } as Program
  // Nothing looks into it, so its length is enough.
  const all = { length: pages * PAGE }
  const image = { ...imageIn(memoryHere(), begun), place: { guest: { all } } } as unknown as Image
  slots.runs(image)
  slots.give(image)
  expect(slots.held).toBe(held)
})
test("each of those that come back begins, in any order of everything else", () => {
  const wrong: string[] = []
  for (let seed = 1; seed <= SEEDS; seed++) {
    const why = anyOrder(randomFrom(seed))
    if (why) wrong.push(`seed ${seed}: ${why}`)
  }
  expect(wrong).toEqual([])
})
