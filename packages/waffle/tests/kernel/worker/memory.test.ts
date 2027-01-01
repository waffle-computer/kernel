/** All programs of a page have one amount of memory together. Who takes it all must not keep a shell from starting something. */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { countPages } from "../given-memory.ts"
import { afterEach, expect, spyOn } from "bun:test"
import { holderAmong, RetentionProbe } from "../../precise-retainers.ts"
import { bootReleased as bootIt, bootWith, releasedPrograms } from "../check.ts"
import { packed } from "../packed.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { ENOMEM } from "../../../kernel/abi/wire.ts"
import { liveIn } from "../processes.ts"
import { besideHost, sceneOf } from "../scene.ts"
import { sh } from "./driver.ts"
import { KernelError } from "../../../kernel/tables/kernel-error.ts"
import { brokenRules } from "../audit/rules.ts"
import { Doing, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { condemn } from "./children.ts"
import { dropLarge, engine, sizeOf, spareMemory } from "../../../kernel/worker/program.ts"
import { EMPTY_TABLE, MOST_ENTRIES } from "../../../kernel/worker/long-work.ts"
import type { MemoryLimits } from "../../../kernel/worker/instances/memory-budget.ts"
import { NoRoom } from "../../../kernel/worker/instances/refusal.ts"
import { Room } from "../../../kernel/worker/instances/room.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP, type Shape } from "./module.ts"
import { kill, NOT_DONE, within } from "./neighbour.ts"
import { growsShared, threaded } from "./threaded.ts"

const LIMITS: MemoryLimits = { pages: 6144, spare: 2048, small: 256, shared: 1024 }
const STEP = 256
/** Only for programs that never have all they get. */
const HANG_MS = 30_000
/** The timer for that runs longer than its test. */
const RESTS_LONG = { slots: 12, pages: 480, grown: 32, restMs: 600_000 }
const FULL = 33
/** So often a loop asks for what it never gets. */
const REFUSALS = 100

const EXIT = { module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }

const opened: SuspendHost[] = []
/** The host stops after its test. Until then its timer and its wait for other Workers keep it, with the memories of its programs. */
async function stopsLater(booting: Promise<SuspendHost>): Promise<SuspendHost> {
  const host = await booting
  opened.push(host)
  return host
}
const bootReleased = (more?: Parameters<typeof bootIt>[0]): Promise<SuspendHost> =>
  stopsLater(bootIt(more))
const stopHosts = (): void => {
  for (const host of opened.splice(0)) host.stop()
}
afterEach(stopHosts)

/** Until it gets no more. */
const takesAll = [Op.LOOP, VOID].concat(
  constant(STEP),
  Op.MEMORY_GROW,
  0,
  constant(-1),
  Op.I32_NE,
  Op.BR_IF,
  0,
  Op.END,
)
/** What the program has in its memory: how long it sleeps, one byte of text, and where that is. */
const SLEEP_AT = 0
const TEXT_AT = 16
const TEXTS_AT = 20
const WROTE_AT = 28
const asWords = (...words: number[]): Uint8Array => new Uint8Array(new Uint32Array(words).buffer)
/** Takes all it gets, writes one byte, and sleeps with what it has. */
const hog: Shape = {
  imports: [
    {
      module: "runtime_proc",
      name: "clock_nanosleep",
      params: [I32, I32, I32, I32],
      results: [I32],
    },
    {
      module: "wasi_snapshot_preview1",
      name: "fd_write",
      params: [I32, I32, I32, I32],
      results: [I32],
    },
  ],
  functions: [
    {
      code: takesAll.concat(
        [1, TEXTS_AT, 1, WROTE_AT].flatMap(constant),
        call(1),
        DROP,
        [1, 0, SLEEP_AT, 0].flatMap(constant),
        call(0),
        DROP,
      ),
      export: "_start",
    },
  ],
  pages: 1,
  data: [
    { at: SLEEP_AT, bytes: asWords(1000) },
    { at: TEXTS_AT, bytes: asWords(TEXT_AT, 1) },
  ],
}
/** Starts so many of them. `held` is what all programs have at the moment when the last one hears that there is no more. */
function startHogs(host: SuspendHost, count: number) {
  const { promise: held, resolve } = Promise.withResolvers<number>()
  let full = 0
  const stdout = ({ length }: Uint8Array): void => {
    full += length
    if (full === count) resolve(host.kernel.memoryHeld())
  }
  const running = Array.from({ length: count }, () =>
    sh(host, "/work/hog", { stdout, atOnce: true }),
  )
  return { running, held }
}
/** Grows by `pages`, and its status is `FULL` when it may not. */
const growOnce = (pages: number): Shape => ({
  imports: [EXIT],
  functions: [
    {
      code: constant(pages).concat(
        Op.MEMORY_GROW,
        0,
        constant(-1),
        Op.I32_EQ,
        Op.IF,
        VOID,
        constant(FULL),
        call(0),
        Op.END,
      ),
      export: "_start",
    },
  ],
  pages: 1,
})

async function withPrograms(
  shapes: Readonly<Record<string, Shape>>,
  memory = LIMITS,
  diagnostic: (text: string) => void = () => {},
): Promise<SuspendHost> {
  const host = await bootReleased({ memory, diagnostic })
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  for (const [name, shape] of Object.entries(shapes)) root.put(`/work/${name}`, build(shape), 0o755)
  return host
}
/** Once nothing runs, only the instances that are kept count. */
const isRight = ({ kernel, slots, files }: SuspendHost): void => {
  expect(brokenRules(kernel, files)).toEqual([])
  expect(kernel.memoryHeld()).toBe(slots.held)
}

testReleased(
  "nothing keeps a host that has stopped, nor the memories of its programs",
  async () => {
    const once = async (): Promise<RetentionProbe> => {
      const host = await bootReleased({ kept: RESTS_LONG })
      await sh(host, "echo a | cat")
      return new RetentionProbe(host)
    }
    const probe = await once()
    stopHosts()
    expect(await holderAmong([probe])).toBeUndefined()
  },
)

testReleased(
  "what programs had is given back, also after forks, traps and signals",
  async () => {
    const host = await withPrograms({
      grow: growOnce(700),
      trap: {
        functions: [
          { code: constant(100).concat(Op.MEMORY_GROW, 0, DROP, Op.UNREACHABLE), export: "_start" },
        ],
        pages: 3,
      },
    })
    const scripts = [
      "clear >/dev/null",
      "echo a | cat | cat",
      "(:; (:; clear >/dev/null); :)",
      "x=$(echo $(echo b)); echo $x",
      "/work/grow; /work/trap 2>/dev/null; echo c",
      "sleep 100 & kill $!; wait; echo d",
      "bash -c 'a=$(echo e); echo $a'",
    ]
    for (const script of scripts) await sh(host, script)
    isRight(host)
    expect(host.slots.held).toBeGreaterThan(0)
  },
  60_000,
)

/** A shell with 16 MiB. */
const GROWS = "y=0123456789abcdef; for i in $(seq 20); do y=$y$y; done"
/** It forks three times. */
const FORKS = `${GROWS}; for i in 1 2 3; do x=$(echo $i); done; echo $x \${#y}`
testReleased("stopping an older host leaves the newest host's fork buffer alone", async () => {
  const older = await bootReleased({ kept: RESTS_LONG })
  const host = await bootReleased({ kept: RESTS_LONG })
  const { kernel, slots } = host
  expect((await sh(host, FORKS)).out).toBe("3 16777216\n")
  const held = kernel.memoryHeld()
  expect(held).toBeGreaterThan(slots.held)
  older.stop()
  engine.doing(Doing.NewInstance)
  expect(kernel.doing(Doing.Other)).toBe(Doing.NewInstance)
  expect(kernel.memoryHeld()).toBe(held)
  host.stop()
  expect(kernel.memoryHeld()).toBe(slots.held)
})

testReleased("a retired host drops the spare fork buffer without changing its row", async () => {
  const host = await bootReleased({ kept: RESTS_LONG })
  const { kernel, slots } = host
  const page = await besideHost(host, PAGE_OWNER)
  expect((await sh(host, FORKS)).out).toBe("3 16777216\n")
  expect(kernel.memoryHeld()).toBeGreaterThan(slots.held)
  condemn(page.kernel, kernel.worker)
  const held = kernel.memoryHeld()
  host.stop()
  expect(kernel.memoryHeld()).toBe(held)
  expect(dropLarge()).toBe(false)
})

testReleased(
  "what a large program that forks leaves for its next fork counts, and goes when others need room",
  async () => {
    // All hosts of a process share the buffer that is left. One that has rested drops it, also when another host has it.
    const older = await withPrograms({})
    await sh(older, FORKS)
    const host = await withPrograms({})
    expect(older.kernel.memoryHeld()).toBe(older.slots.held)

    const { kernel, slots } = host
    const { counts } = spareMemory
    let [left, most] = [0, 0]
    spareMemory.counts = (pages) => {
      counts(pages)
      left += pages
      most = Math.max(most, left)
    }
    try {
      expect((await sh(host, FORKS)).out).toBe("3 16777216\n")
      expect(most).toBeGreaterThan(0)
      expect(kernel.memoryHeld()).toBe(slots.held + left)
      older.slots.rest()
      expect([left, kernel.memoryHeld()]).toEqual([0, slots.held])

      await sh(host, FORKS)
      slots.makeRoom()
      expect([left, kernel.memoryHeld()]).toEqual([0, 0])
      isRight(host)
    } finally {
      spareMemory.counts = counts
    }
  },
  60_000,
)

testReleased("a shell forks when what its Worker only keeps is in the way", async () => {
  const memory = { ...LIMITS, pages: 1 << 17, spare: 0 }
  const host = await bootReleased({ memory, diagnostic: () => {} })
  const { kernel, counters } = host
  // Whoever has run twice keeps its memory.
  const names = "cat head tail sort wc uniq tr cut"
  await sh(
    host,
    `for each in ${names}; do $each x </dev/null; $each x </dev/null; done 2>/dev/null`,
  )
  // What a fork saves of the shell needs room. That is there only without what the others have left.
  memory.pages = kernel.memoryHeld()
  expect(counters.starved).toBe(0)
  const forked = await sh(host, "(echo child); echo parent")
  expect([forked.out, forked.err]).toEqual(["child\nparent\n", ""])
  expect(counters.starved).toBeGreaterThan(0)
  // One after the other, because a second child would need room beside the first.
  const { out, err } = await sh(host, "seq 1; seq 2; seq 3")
  expect([out, err]).toEqual(["1\n1\n2\n1\n2\n3\n", ""])
  isRight(host)
})

/**
 * Another Worker that keeps `pages` until somebody needs them, and gives up `step` of them each time. It is on this thread, so it
 * hears nothing while a call stops that.
 */
async function keeping(host: SuspendHost, pages: number, step = pages) {
  const kernel = (await besideHost(host, 1)).kernel
  countPages(kernel, pages)
  const looks = setInterval(() => kernel.helpStarving(), 1)
  const kept = { pages, [Symbol.dispose]: () => clearInterval(looks) }
  kernel.onStarving = () => {
    const given = Math.min(step, kept.pages)
    countPages(kernel, -given)
    kept.pages -= given
  }
  return kept
}
/** Room for as many as `GROWS` makes a shell, and half of one more. */
async function roomFor(shells: number, sliceMs?: number) {
  const memory = { ...LIMITS, pages: 1 << 17, spare: 0 }
  const host = await bootReleased({ memory, sliceMs, diagnostic: () => {} })
  const { out } = await sh(host, `${GROWS}; (:); read pages rest </proc/$$/statm; echo $pages`)
  const size = Number(out)
  memory.pages = Math.floor(size * (shells + 0.5))
  return { host, memory, size }
}
testReleased("a fork that waits for the other Workers doesn't stop its own", async () => {
  const { host, size } = await roomFor(2)
  using other = await keeping(host, size)
  const { out, err } = await sh(host, `${GROWS}; x=$(echo a); echo $x`)
  expect({ out, err, kept: other.pages }).toEqual({ out: "a\n", err: "", kept: 0 })
  // What the shell has left for its next fork counts too.
  host.slots.makeRoom()
  isRight(host)
})
testReleased("nor does a parent that needs a memory of its own while its child waits", async () => {
  // While the parent moves there are its saved memory, its new one and that of the child.
  const { host, size } = await roomFor(3)
  using other = await keeping(host, size)
  const { out, err } = await sh(host, `${GROWS}; sleep 0.2 | (read x; echo child); echo parent`)
  expect({ out, err, kept: other.pages }).toEqual({ out: "child\nparent\n", err: "", kept: 0 })
  host.slots.makeRoom()
  isRight(host)
})
testReleased("a parent stays where it is while its child waits for room itself", async () => {
  // Room for the saved memory of both and for a third one, which only the child of the child is to get. Without turns that
  // end, nobody moves for another reason on a busy computer.
  const { host, size } = await roomFor(3, Infinity)
  const { splits } = host.counters
  // The other Worker has to be asked more than once.
  const step = Math.ceil(size / 5)
  using other = await keeping(host, size, step)
  const { out, err } = await sh(
    host,
    `${GROWS}; (x=$(echo a); echo child $x); echo parent $? \${#y}`,
  )
  const moved = host.counters.splits - splits
  expect({ out, err, moved }).toEqual({ out: "child a\nparent 0 16777216\n", err: "", moved: 0 })
  expect(size - other.pages).toBeGreaterThan(step)
  host.slots.makeRoom()
  isRight(host)
})
testReleased("nor does an exec that waits for room for the bytes of its program", async () => {
  const long: Shape = { ...growOnce(1), customs: [["filler", new Uint8Array(64 << 16)]] }
  const host = await withPrograms({ long }, { ...LIMITS, pages: 1000, spare: 0 })
  // Enough for a shell alone.
  using other = await keeping(host, 840)
  const { status, err } = await sh(host, "exec /work/long")
  expect({ status, err, kept: other.pages }).toEqual({ status: 0, err: "", kept: 0 })
  isRight(host)
})
testReleased("nor does the start of a program that waits for room for its memory", async () => {
  const host = await withPrograms(
    { large: { ...growOnce(1), pages: 600 } },
    { ...LIMITS, pages: 1200, spare: 0 },
  )
  using other = await keeping(host, 800)
  const { out, err } = await sh(host, "/work/large; echo $?")
  expect({ out, err, kept: other.pages }).toEqual({ out: "0\n", err: "", kept: 0 })
  isRight(host)
})
testReleased("the start of a program waits for room for its tables too", async () => {
  // They take 320 pages.
  const table = MOST_ENTRIES - EMPTY_TABLE
  const host = await withPrograms(
    { large: { ...growOnce(1), pages: 600, table } },
    { ...LIMITS, pages: 1200, spare: 0 },
  )
  // Without its tables there would be room.
  using other = await keeping(host, 400)
  const { out, err } = await sh(host, "/work/large; echo $?")
  expect({ out, err, kept: other.pages }).toEqual({ out: "0\n", err: "", kept: 0 })
  isRight(host)
})
testReleased("one with threads asks only for what its shared memory lacks", async () => {
  const [had, all, other] = [500, 600, 460]
  const leaves = (status: number, pages: number): Uint8Array<ArrayBuffer> =>
    threaded({ main: constant(status).concat(call(0)), thread: [Op.UNREACHABLE], pages })
  // Without what the other Worker keeps there is room for that, but not for all of its pages once more.
  const memory = { ...LIMITS, pages: other + all - 10, spare: 0 }
  const host = await bootReleased({ memory, diagnostic: () => {} })
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  root.put("/work/first", leaves(0, had), 0o755)
  root.put("/work/next", leaves(3, all), 0o755)
  expect(await sh(host, "/work/first")).toMatchObject({ status: 0, err: "" })
  expect(host.kernel.sharedHeld()).toBe(had)
  using kept = await keeping(host, other)
  const { status, err } = await sh(host, "exec /work/next")
  expect({ status, err, kept: kept.pages }).toEqual({ status: 3, err: "", kept: 0 })
  expect(host.kernel.sharedHeld()).toBe(all)
  isRight(host)
})
testReleased("and so does a fork", async () => {
  // Without turns that end, only the fork asks for room.
  const { host, memory, size } = await roomFor(2, Infinity)
  host.slots.makeRoom()
  const shell = await host.programFor("dash")
  // As if it were a program from outside, with tables larger than its memory. That may have up to half as much again as it uses.
  shell.tables = 4 * size
  memory.pages = 2 * shell.tables + 3 * size
  // Beside this there is room for the tables of one, but not of two.
  using other = await keeping(host, 2 * size)
  const { out, err } = await sh(host, `${GROWS}; x=$(echo a); echo $x`)
  expect({ out, err, kept: other.pages }).toEqual({ out: "a\n", err: "", kept: 0 })
  host.slots.makeRoom()
  isRight(host)
})
testReleased(
  "a fork without room is refused to the child that asks, and its parent goes on",
  async () => {
    const { host } = await roomFor(2)
    const { out, err } = await sh(
      host,
      `${GROWS}; (x=$(echo a); echo child); echo parent $? \${#y}`,
    )
    expect(out).toBe("parent 2 16777216\n")
    expect(err).toContain("Cannot fork")
    expect(host.counters.starved).toBeGreaterThan(0)
    host.slots.makeRoom()
    isRight(host)
  },
)

testReleased(
  "a program that comes from another Worker and can never have room is refused at once",
  async () => {
    const memory = { pages: 1000, spare: 0, small: 0, shared: 0 }
    const host = await bootReleased({ memory, diagnostic: () => {} })
    const program = await host.programFor("clear")
    const { starved } = host.counters
    const room = new Room(host.kernel, host.instances, undefined)
    const at = { rounds: undefined }
    expect(room.toGoOn(makeTask(0, 1), program, at, memory.pages + 1)).toBe(-ENOMEM)
    expect(host.counters.starved).toBe(starved)
    isRight(host)
  },
)

testReleased(
  "the page hears once of each program without room, and not of all of them",
  async () => {
    const said: string[] = []
    const large: Shape = { ...growOnce(1), pages: LIMITS.pages + 1 }
    const host = await withPrograms({ large }, LIMITS, (text) => void said.push(text))
    const loop = (step: string): string =>
      `i=0; while [ $i -lt ${REFUSALS} ]; do i=$((i+1)); ${step}; done 2>/dev/null; echo $?`
    expect((await sh(host, loop("/work/large"))).out).toBe("126\n")
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/^no instance of .*: RangeError/)
    // Each of these is another program.
    const others = loop("cp /work/large /work/l$i; /work/l$i")
    expect((await sh(host, others)).out).toBe("126\n")
    expect(said.length).toBeGreaterThan(1)
    expect(said.length).toBeLessThan(REFUSALS / 2)
    isRight(host)
  },
)

testReleased("a program that has grown gets no instance from before that", async () => {
  const host = await withPrograms({})
  await sh(host, "(:); :")
  const program = await host.programFor("dash")
  const room = new Room(host.kernel, host.instances, undefined)
  const [p, at] = [makeTask(0, 1), { rounds: undefined }]
  const [before, after] = [100, 300]
  const reserve = (pages: number): number => room.toGoOn(p, program, at, pages)
  // It has grown since it asked.
  expect(reserve(before)).toBe(0)
  expect([room.take(p, program, after) === undefined, room.has(p)]).toEqual([true, false])
  // It asks again.
  expect([reserve(before), reserve(after)]).toEqual([0, 0])
  const image = room.take(p, program, after)!
  expect(sizeOf(image)).toBe(after)
  host.instances.give(image)
  isRight(host)
})

testReleased(
  "a saved program without room makes no instance, and may have what is spare",
  async () => {
    const host = await withPrograms({})
    await sh(host, "(:); :")
    const { instances, kernel, slots } = host
    slots.makeRoom()
    const program = await host.programFor("dash")
    const p = makeTask(0, 1)
    const [left, fits] = [400, 300]
    const taken = LIMITS.pages - kernel.memoryHeld() - left
    countPages(kernel, taken)
    const { made } = slots.counts
    expect(() => instances.get(program, p, left + 1)).toThrow(NoRoom)
    expect(slots.counts.made).toBe(made)
    const image = instances.get(program, p, fits)
    expect(sizeOf(image)).toBe(fits)
    instances.give(image)
    countPages(kernel, -taken)
    isRight(host)
  },
)

testReleased("an instance whose first bytes find no room gives its memory back", async () => {
  let refusals = Infinity
  // Only a program that the build has packed has no bytes with it.
  const { bytes } = await packed(
    "seven",
    build({
      imports: [EXIT],
      functions: [{ code: constant(7).concat(call(0)), export: "_start" }],
      pages: 40,
      data: [{ at: 1024, bytes: new Uint8Array([1, 2, 3]) }],
    }),
  )
  const rows = (await releasedPrograms(RELEASE)).concat({
    id: "seven",
    path: "/usr/bin/seven",
    aliases: [],
  })
  const host = await stopsLater(
    bootWith(rows, (id) => (id === "seven" ? bytes : `${RELEASE}/${id}.wasm`), undefined, {
      memory: LIMITS,
      diagnostic: () => {},
    }),
  )
  const { firstBytes } = host.instances
  host.instances.firstBytes = (image) => {
    // The shell that starts it is packed as well.
    if (refusals === 0 || image.program.name !== "seven") return firstBytes(image)
    refusals--
    throw new RangeError("Out of memory")
  }
  const { out } = await sh(host, "seven 2>/dev/null; echo $?")
  expect(out).toBe("126\n")
  isRight(host)
  refusals = 3
  expect((await sh(host, "seven; seven; echo $?")).out).toBe("7\n")
  expect(refusals).toBe(0)
  isRight(host)
})

testReleased(
  "a program that takes all it gets leaves enough for a shell, and gives it back when it is killed",
  async () => {
    const host = await withPrograms({ hog, grow: growOnce(LIMITS.pages / 2) })
    const { kernel } = host
    const before = liveIn(kernel)
    const { running, held } = startHogs(host, 3)
    const taken = await within(held, HANG_MS)
    if (taken === NOT_DONE) throw new Error("the programs never have all they get")
    expect(taken).toBeLessThanOrEqual(LIMITS.pages)
    expect(taken).toBeGreaterThan(LIMITS.pages - LIMITS.spare - STEP)
    expect(await sh(host, "echo a | cat | cat; clear >/dev/null; echo $?")).toMatchObject({
      out: "a\n0\n",
      status: 0,
    })
    expect(await sh(host, "/work/grow; echo $?")).toMatchObject({ out: `${FULL}\n` })
    const scene = await sceneOf(host)
    for (const slot of liveIn(kernel)) if (!before.includes(slot)) kill(scene, slot)
    await Promise.all(running)
    isRight(host)
    expect(await sh(host, "/work/grow; echo $?")).toMatchObject({ out: "0\n" })
    isRight(host)
  },
  60_000,
)

testReleased(
  "a program that begins with more than there is does not run, and nothing is lost",
  async () => {
    const host = await withPrograms({
      huge: { ...growOnce(1), pages: LIMITS.pages + 1 },
      starts: {
        functions: [
          { code: constant(300).concat(Op.MEMORY_GROW, 0, DROP) },
          { code: [], export: "_start" },
        ],
        pages: 1,
        start: 0,
      } as Shape,
    })
    // A shell on Linux says and answers the same when `execve` fails with ENOMEM. "Out of memory" is the C library's text for it.
    const huge = "/usr/bin/dash: 1: /work/huge: Out of memory\n126\n"
    expect(await sh(host, "/work/huge 2>&1; echo $?")).toMatchObject({ out: huge })
    expect(await sh(host, "/work/starts; /work/starts; echo $?")).toMatchObject({ out: "0\n" })
    isRight(host)
  },
  60_000,
)

/** A shell with 16 MiB whose child waits, so that both need an instance. */
const LARGE =
  "(sleep 1; echo go) | (y=0123456789abcdef; for i in $(seq 20); do y=$y$y; done; (read l; echo $l); echo ${#y})"
const LARGE_PAGES = 256
/** The most that all programs of `script` have at one time. */
async function mostOf(script: string): Promise<number> {
  const host = await withPrograms({})
  const { kernel } = host
  const count = kernel.countMemory.bind(kernel)
  let most = 0
  kernel.countMemory = (pages) => {
    const has = count(pages)
    most = Math.max(most, kernel.memoryHeld())
    return has
  }
  await sh(host, script)
  expect(most).toBeGreaterThan(LARGE_PAGES)
  return most
}
/** Starts with too little for a second shell of that size, though there is enough to save the first one. */
const almostEnough = async (): Promise<SuspendHost> => {
  const pages = (await mostOf(LARGE)) - LARGE_PAGES
  const host = await bootReleased({ memory: { ...LIMITS, pages, spare: 0 }, diagnostic: () => {} })
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  return host
}
testReleased(
  "a shell whose child has the last memory goes on once there is room again",
  async () => {
    const host = await almostEnough()
    expect(await sh(host, LARGE)).toMatchObject({ out: "go\n16777216\n", status: 0 })
    expect(host.counters.starved).toBeGreaterThan(0)
    host.slots.makeRoom()
    isRight(host)
  },
  60_000,
)
testReleased(
  "memory that threads share counts for all programs, and stays when its program is over",
  async () => {
    const host = await withPrograms({ rest: growOnce(LIMITS.pages - LIMITS.spare - 600) })
    const { root } = await sceneOf(host)
    root.put("/work/shared", growsShared(STEP), 0o755)
    const { kernel, slots } = host
    const status = async (script: string): Promise<string> =>
      (await sh(host, `${script}; echo $?`)).out
    expect(await status("/work/rest")).toBe("0\n")
    // It begins with one page, so a fourth step would be too much.
    expect(await status("/work/shared")).toBe(`${Math.floor((LIMITS.shared - 1) / STEP)}\n`)
    expect(kernel.sharedHeld()).toBe(1 + 3 * STEP)
    expect(kernel.memoryHeld()).toBe(slots.held)
    expect(await status("/work/rest")).toBe(`${FULL}\n`)
    // The next one gets the same memory, which is as large already.
    expect(await status("/work/shared")).toBe("3\n")
    expect(kernel.sharedHeld()).toBe(1 + 3 * STEP)
    expect(brokenRules(kernel, host.files)).toEqual([])
  },
  60_000,
)
testReleased(
  "a program with threads is refused at once when their memories may have no more",
  async () => {
    const host = await withPrograms({}, { ...LIMITS, shared: 0 })
    const { root } = await sceneOf(host)
    root.put("/work/shared", growsShared(STEP), 0o755)
    expect((await sh(host, "/work/shared 2>/dev/null; echo $?")).out).toBe("126\n")
    // Nobody was asked to give something up for it.
    expect(host.counters.starved).toBe(0)
    expect(host.kernel.sharedHeld()).toBe(0)
  },
  60_000,
)

/** Shells that wait for each other, so that several need an instance at the same time. */
const NESTED =
  "( ( ( sleep 0.02; echo a ); echo b | cat ); echo c ) | cat; echo $(sleep 0.02; echo d)"
/** With very little the shell itself can't start. Whoever starts it hears that there is no memory, and nothing else. */
async function endOf(host: SuspendHost, script: string): Promise<string> {
  try {
    const { out, status } = await sh(host, script)
    return `status ${status}, ${JSON.stringify(out)}`
  } catch (error) {
    if (!(error instanceof KernelError) || error.errno !== ENOMEM) throw error
    return "not started"
  }
}
testReleased(
  "however little memory there is, every process ends and everything is given back",
  async () => {
    const ends: string[] = []
    for (let pages = 8; pages <= 4096; pages = Math.ceil(pages * 1.5)) {
      const host = await bootReleased({
        memory: { pages, spare: 0, small: 0, shared: pages },
        diagnostic: () => {},
      })
      const { root } = await sceneOf(host)
      root.mkdir("/work")
      ends.push(`${pages} pages: ${await endOf(host, NESTED)}`)
      isRight(host)
    }
    console.log(ends.join("\n"))
    expect(ends.at(-1)).toContain(JSON.stringify("a\nb\nc\nd\n"))
  },
  120_000,
)

// Firefox throws nothing but this text.
testReleased.each([new RangeError("could not allocate memory"), "out of memory"])(
  "a program begins later when the browser has no memory now: %p",
  async (refusal) => {
    const host = await withPrograms({ grow: growOnce(1) })
    const { slots } = host
    const heard: boolean[] = []
    const other = (await besideHost(host, 1)).kernel
    other.onStarving = (isExhausted) => heard.push(isExhausted)
    const refuse = (): never => {
      throw refusal
    }
    // Once more after its own Worker has given up what it keeps.
    const take = spyOn(slots, "take").mockImplementationOnce(refuse).mockImplementationOnce(refuse)
    const { out } = await sh(host, "/work/grow; echo $?")
    expect(out).toBe("0\n")
    expect(host.counters.starved).toBe(1)
    other.helpStarving()
    expect(heard).toEqual([true])
    take.mockRestore()
  },
)
testReleased(
  "the others hear of a browser without memory also when what one Worker keeps was enough",
  async () => {
    const host = await withPrograms({ grow: growOnce(1) })
    const { slots } = host
    const heard: boolean[] = []
    const other = (await besideHost(host, 1)).kernel
    other.onStarving = (isExhausted) => heard.push(isExhausted)
    const take = spyOn(slots, "take").mockImplementationOnce(() => {
      throw new RangeError("could not allocate memory")
    })
    expect((await sh(host, "/work/grow; echo $?")).out).toBe("0\n")
    take.mockRestore()
    other.helpStarving()
    expect(heard).toEqual([true])
  },
)
testReleased("a Worker without memory still hears that another one had none either", async () => {
  const host = await bootReleased()
  const { kernel } = host
  const heard: boolean[] = []
  kernel.onStarving = (isExhausted) => heard.push(isExhausted)
  const other = (await besideHost(host, 1)).kernel
  for (const isExhausted of [true, false]) {
    // Of its own it hears nothing.
    kernel.starve(isExhausted)
    kernel.helpStarving()
    expect(heard).toEqual([])
    other.starve(isExhausted)
    kernel.starve(isExhausted)
    kernel.helpStarving()
    expect(heard.splice(0)).toEqual([isExhausted])
  }
})
