/**
 * A Worker with nothing to do makes empty memories for the next new programs. Once the programs of a page have seven, that of
 * one that has run only once goes to the next new one. Only with the core in Rust.
 */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { countMemories, countPages } from "../given-memory.ts"
import { expect, test } from "bun:test"
import { ENV, run, sh } from "./driver.ts"
import { MEMORY } from "../../../kernel/worker/instances/memory-budget.ts"
import { NoRoom } from "../../../kernel/worker/instances/refusal.ts"
import { Slots } from "../../../kernel/worker/instances/slots.ts"
import { type Image, type Program, sizeOf } from "../../../kernel/worker/program.ts"
import { undone } from "../../../kernel/worker/undo.ts"
import { I32, Misc, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { bootReleased, bootWith, releasedPrograms } from "../check.ts"
import { KernelError } from "../../../kernel/tables/kernel-error.ts"
import { Errno, G } from "../../../kernel/tables/layout.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { besideHost, sceneOf } from "../scene.ts"
import { build, call, constant, DROP } from "./module.ts"
import { auditKernel } from "../audit/kernel.ts"

/** A child has its parent's memory for as long as it likes. After a time the parent would get another one, and that would be counted. */
const NO_LIMIT = {
  sliceMs: Infinity,
  lentSliceMs: Infinity,
  sharedSliceMs: Infinity,
  wakeSliceMs: Infinity,
}
const boot = (more: Parameters<typeof bootReleased>[0] = {}) =>
  bootReleased({ ...NO_LIMIT, checked: true, ...more })
/** So many memories are made before one is handed on. */
const keeping = (own: number) => ({ kept: { slots: 12, pages: 480, grown: 32, own } })
type Host = Awaited<ReturnType<typeof boot>>
/** Runs it, and says how many memories were made and how many were passed on meanwhile. */
async function memories(host: Host, script: string): Promise<{ made: number; passedOn: number }> {
  const before = { ...host.slots.counts }
  expect(await sh(host, script)).toMatchObject({ status: 0, err: "" })
  const { made, passedOn, wrong } = host.slots.counts
  expect(wrong).toEqual([])
  const passed = passedOn - before.passedOn
  return { made: made - before.made - passed, passedOn: passed }
}
const SIX = "cat /dev/null; seq 1; head /dev/null; tail /dev/null; sort /dev/null; wc /dev/null"

testReleased("the eighth program begins in the memory of the first that has ended", async () => {
  const host = await boot()
  expect(await memories(host, SIX)).toEqual({ made: 7, passedOn: 0 })
  // `bash` needs more than `cat` had, and that is counted as well. The script itself runs in `dash`.
  expect(await memories(host, "bash -c 'echo hello'")).toEqual({ made: 0, passedOn: 1 })
  expect(host.slots.counts.dropped).toBe(0)
  expect(host.slots.counts.checked).toBeGreaterThan(0)
  host.slots.makeRoom()
  expect([host.kernel.memoryHeld(), host.kernel.memoriesHeld()]).toEqual([0, 0])
  expect(auditKernel(host.kernel)).toEqual([])
  // The Worker has none now, so the next ones make theirs.
  expect(await memories(host, "clear")).toEqual({ made: 2, passedOn: 0 })
})
testReleased("a program that comes back takes nobody's memory, and keeps its own", async () => {
  const host = await boot(keeping(2))
  expect(await memories(host, "cat /dev/null")).toEqual({ made: 2, passedOn: 0 })
  expect(await memories(host, "seq 1")).toEqual({ made: 0, passedOn: 1 })
  // `seq` has run only once, and has the memory of `cat`.
  expect(await memories(host, "cat /dev/null")).toEqual({ made: 1, passedOn: 0 })
  expect(await memories(host, "seq 1; cat /dev/null")).toEqual({ made: 0, passedOn: 0 })
})

/** The most pages that each third program may have. */
const MOSTS = [undefined, 40, 60]
const PROGRAMS = 12
const LOAD = [0x28, 2, 0]
const [AT, NEXT, SIZE] = [
  [Op.LOCAL_GET, 0],
  [Op.LOCAL_SET, 0],
  [Op.MEMORY_SIZE, 0].concat(constant(16), Op.I32_SHL),
]
/** Traps unless all from the address in the local to the end of the memory is zero. */
const EMPTY = [Op.LOOP, VOID].concat(
  AT,
  LOAD,
  [Op.IF, VOID, Op.UNREACHABLE, Op.END],
  AT,
  constant(4),
  Op.I32_ADD,
  NEXT,
  AT,
  SIZE,
  Op.I32_LT_U,
  [Op.BR_IF, 0, Op.END],
)
const FILL = constant(0).concat(constant(0x55), SIZE, Op.MISC, Misc.MEMORY_FILL, 0)
// The warm sort grows from 21 pages to 72. Each program may have only what it asks for, so growth ahead cannot turn that into a
// larger memory, or hide a failed grow.
const INITIAL = 21
const SORT_GROWTH = 51
const TOO_LARGE = 65
function growing(pages: number, after: readonly number[]): Uint8Array<ArrayBuffer> {
  const code = constant(pages).concat(
    Op.MEMORY_GROW,
    0,
    constant(INITIAL),
    Op.I32_NE,
    [Op.IF, VOID, Op.UNREACHABLE, Op.END],
    EMPTY,
    after,
  )
  return build({
    pages: INITIAL,
    most: INITIAL + pages,
    functions: [{ locals: [I32], export: "_start", code }],
  })
}
async function growingHost(): Promise<Host> {
  // The second program only checks. Identical binaries would share the first program's instance.
  const files = new Map([
    ["grow", growing(SORT_GROWTH, FILL)],
    ["other", growing(SORT_GROWTH, [])],
    ["large", growing(TOO_LARGE, FILL)],
  ])
  const rows = Array.from(files.keys(), (id) => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
  return bootWith(rows, (id) => files.get(id)!)
}
async function runGrowing(host: Host, id: string): Promise<void> {
  expect(await sh(host, "", { argv: [`/usr/bin/${id}`] })).toMatchObject({ status: 0, err: "" })
}

test("a grown instance starts clean on reuse, but a larger one is dropped", async () => {
  const host = await growingHost()
  try {
    await runGrowing(host, "grow")
    await runGrowing(host, "grow")
    expect(host.slots.counts).toMatchObject({ made: 1, reused: 1, dropped: 0 })
    await runGrowing(host, "large")
    expect(host.slots.counts).toMatchObject({ made: 2, dropped: 1 })
  } finally {
    host.stop()
  }
})

testReleased("a grown memory is empty when another program takes it", async () => {
  const host = await growingHost()
  // Other Workers already hold enough memories to make this Worker pass one on.
  const others = 7
  countMemories(host.kernel, others)
  try {
    await runGrowing(host, "grow")
    await runGrowing(host, "other")
    expect(host.slots.counts).toMatchObject({ made: 2, passedOn: 1, dropped: 0 })
  } finally {
    countMemories(host.kernel, -others)
    host.stop()
  }
})

/** Grows, looks for what somebody else has left, and leaves a full memory. Every other one has data, where the next one has none. */
function untidy(number: number): Uint8Array<ArrayBuffer> {
  const data = number % 2 === 0 ? [] : [{ at: 0, bytes: new Uint8Array(1024).fill(9) }]
  const start = constant(data.length * 1024).concat(NEXT)
  const grow = constant(1 + (number % 4)).concat(Op.MEMORY_GROW, 0, DROP)
  return build({
    functions: [{ locals: [I32], export: "_start", code: start.concat(grow, EMPTY, FILL) }],
    pages: 3 + ((number * 7) % 9),
    most: MOSTS[number % MOSTS.length],
    data,
  })
}
for (const checked of [true, false])
  testReleased(
    `a memory is as empty as a new one, and has the right maximum, ${checked ? "compared with a new one" : "as in a page"}`,
    async () => {
      const files = new Map(Array.from({ length: PROGRAMS }, (_, i) => [`untidy${i}`, untidy(i)]))
      const ids = Array.from(files.keys())
      const rows = ids.map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
      const host = await bootWith(
        (await releasedPrograms(RELEASE)).concat(rows),
        (id) => files.get(id) ?? `${RELEASE}/${id}.wasm`,
        undefined,
        { ...NO_LIMIT, checked, ...keeping(0) },
      )
      // While one is compiled, the Worker has the time to clean up. So all are compiled before the first one runs.
      for (const id of ids) await host.preload(id)
      // The shell and the first one with each maximum have memories of their own.
      expect(await memories(host, ids.join(" && "))).toEqual({
        made: 1 + MOSTS.length,
        passedOn: PROGRAMS - MOSTS.length,
      })
      expect(host.kernel.memoryHeld()).toBe(host.slots.held)
      host.slots.makeRoom()
      expect(host.kernel.memoryHeld()).toBe(0)
      expect(auditKernel(host.kernel)).toEqual([])
    },
  )
testReleased("a script with few programs makes each of them once", async () => {
  const host = await boot()
  const loop = "for i in 1 2 3; do clear; echo a | cat; seq 1; echo b | wc -c; done"
  expect(await memories(host, loop)).toEqual({ made: 5, passedOn: 0 })
  expect(await memories(host, loop)).toEqual({ made: 0, passedOn: 0 })
})

testReleased("a program that runs again has the globals of one that never ran", async () => {
  // As it was before its build packed it. This kernel prepares it, and then its globals can be seen.
  const source = undone(await Bun.file(`${RELEASE}/bash.wasm`).bytes())
  const row = { id: "bash", path: "/usr/bin/bash", aliases: [] }
  const host = await bootWith([row], () => source, undefined, { checked: true })
  const script = "f() { echo $1 $(echo b); }; f a"
  try {
    for (let time = 0; time < 2; time++)
      expect(await sh(host, script, { argv: [row.path, "-c", script] })).toMatchObject({
        out: "a b\n",
        status: 0,
      })
    const { checked, reused, wrong } = host.slots.counts
    expect(wrong).toEqual([])
    expect(checked).toBeGreaterThan(0)
    expect(reused).toBeGreaterThan(0)
  } finally {
    host.stop()
  }
})

/** What the memories of seven programs that have ended take is all that there is. */
async function full(): Promise<Host> {
  const memory = { ...MEMORY, spare: 0 }
  const host = await boot({ memory })
  expect(await memories(host, SIX)).toEqual({ made: 7, passedOn: 0 })
  expect(host.counters.starved).toBe(0)
  memory.pages = host.kernel.memoryHeld()
  return host
}
function isRight({ kernel, slots, counters }: Host): void {
  expect(counters.starved).toBeGreaterThan(0)
  expect(kernel.memoryHeld()).toBe(slots.held)
  expect(auditKernel(kernel)).toEqual([])
}
/** The other Workers are to give up what they only keep, because it was not enough that this one did. */
function askedOthers({ kernel }: Host): void {
  expect(kernel.words[G.Starving]).toBeGreaterThan(0)
}
testReleased("memories that wait for the next program go before a start fails", async () => {
  const host = await full()
  // `cat` left less than `bash` needs, and there is no more.
  expect(await sh(host, "exec bash -c 'echo hello'")).toMatchObject({
    status: 0,
    out: "hello\n",
    err: "",
  })
  isRight(host)
  askedOthers(host)
})
const EXIT = { module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }
testReleased("they go before the file of a program is too large to read", async () => {
  const host = await full()
  const program = build({
    imports: [EXIT],
    functions: [{ code: constant(7).concat(call(0)), export: "_start" }],
    customs: [["filler", new Uint8Array(1 << 22)]],
  })
  const { root } = await sceneOf(host)
  root.put("/tmp/program", program, 0o755)
  expect(await sh(host, "exec /tmp/program")).toMatchObject({ status: 7, err: "" })
  isRight(host)
})

/** Long enough for a Worker that has nothing to do. */
const IDLE_MS = 50
async function afterwards({ slots, kernel }: Host): Promise<{ ahead: number; held: number }> {
  await Bun.sleep(IDLE_MS)
  return { ahead: slots.counts.ahead, held: kernel.memoriesHeld() }
}
/** As if programs of another Worker had so many memories. */
async function elsewhere(host: Host, memories: number): Promise<void> {
  const { kernel } = await besideHost(host, 1)
  countMemories(kernel, memories)
}

testReleased("two empty memories wait for the next new programs", async () => {
  const host = await boot()
  expect(await memories(host, "clear")).toEqual({ made: 2, passedOn: 0 })
  expect(await afterwards(host)).toEqual({ ahead: 2, held: 4 })
  // `cat` and `wc` take them, and two others are made afterwards.
  expect(await memories(host, "echo a | cat | wc -c")).toEqual({ made: 2, passedOn: 0 })
  expect(await afterwards(host)).toEqual({ ahead: 4, held: 6 })
  // `seq` takes one, and with another one the page would have eight.
  expect(await memories(host, "seq 1")).toEqual({ made: 1, passedOn: 0 })
  expect(await afterwards(host)).toEqual({ ahead: 5, held: 7 })
  expect(host.kernel.memoryHeld()).toBe(host.slots.held)
  host.slots.rest()
  expect(await afterwards(host)).toMatchObject({ ahead: 5 })
  host.slots.makeRoom()
  expect([host.kernel.memoryHeld(), host.kernel.memoriesHeld()]).toEqual([0, 0])
})
testReleased("the memories of all Workers count", async () => {
  const host = await boot()
  await elsewhere(host, 4)
  expect(await memories(host, "clear")).toEqual({ made: 2, passedOn: 0 })
  expect(await afterwards(host)).toEqual({ ahead: 1, held: 7 })
  // The first one takes the empty memory, and the second one that of `clear`.
  expect(await memories(host, "seq 1; wc /dev/null")).toEqual({ made: 1, passedOn: 1 })
  expect(await afterwards(host)).toEqual({ ahead: 1, held: 7 })
})
testReleased(
  "none are made while a program waits for room, or after it has found none",
  async () => {
    const memory = { ...MEMORY, pages: 1000, spare: 0 }
    const host = await boot({ memory })
    expect(await memories(host, "clear")).toEqual({ made: 2, passedOn: 0 })
    expect(await afterwards(host)).toEqual({ ahead: 2, held: 4 })
    host.slots.makeRoom()
    // Others have left enough for empty ones, but not for `bash`.
    const others = memory.pages - 4
    countPages(host.kernel, others)
    const start = run(host, {
      argv: ["/usr/bin/bash", "-c", ":"],
      env: ENV,
      cwd: "/work",
      stdout() {},
      stderr() {},
    })
    // It never began, and whoever has started it hears why, as an app does from the page.
    const error = await start.then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(KernelError)
    expect(error).toMatchObject({ errno: Errno.NOMEM })
    expect(host.counters.starved).toBeGreaterThan(0)
    askedOthers(host)
    expect(await afterwards(host)).toEqual({ ahead: 2, held: 0 })
    countPages(host.kernel, -others)
    expect(await memories(host, "clear")).toEqual({ made: 2, passedOn: 0 })
    expect(await afterwards(host)).toEqual({ ahead: 4, held: 4 })
  },
)
testReleased("a saved program without room begins in no empty memory", async () => {
  const host = await boot({ memory: { ...MEMORY, pages: 1000, spare: 0 } })
  const { instances, kernel, slots } = host
  await sh(host, "(:); :")
  slots.makeRoom()
  expect((await sh(host, "", { argv: ["/usr/bin/clear"] })).status).toBe(0)
  expect(await afterwards(host)).toMatchObject({ held: 3 })
  const program = await host.programFor("dash")
  const p = makeTask(0, 1)
  /** All that is left, with the page that such a memory has. */
  const most = (): number => 1000 - kernel.memoryHeld() + 1 - program.tables
  const pages = most()
  const image = instances.get(program, p, pages)
  expect(sizeOf(image)).toBe(pages)
  instances.give(image)
  expect(kernel.memoriesHeld()).toBe(2)
  const { made } = slots.counts
  expect(() => instances.get(program, p, most() + 1)).toThrow(NoRoom)
  expect(slots.counts.made).toBe(made)
  // Only `clear` still has one.
  expect(kernel.memoriesHeld()).toBe(1)
  expect(kernel.memoryHeld()).toBe(slots.held)
  expect(auditKernel(kernel)).toEqual([])
})
for (const over of [0, 1])
  testReleased(
    `a saved program that needs ${over} pages too many, and another one's memory`,
    async () => {
      const memory = { ...MEMORY, pages: 1000, spare: 0 }
      const host = await boot({ memory, ...keeping(0) })
      const { instances, kernel, slots } = host
      expect((await sh(host, "", { argv: ["/usr/bin/clear"] })).status).toBe(0)
      expect(kernel.memoriesHeld()).toBe(1)
      const program = await host.programFor("bash")
      // The memory of `clear` counts already, and its table goes.
      const pages = memory.pages - program.tables
      const get = () => instances.get(program, makeTask(0, 1), pages + over)
      if (over > 0) expect(get).toThrow(NoRoom)
      else {
        const image = get()
        expect([kernel.memoriesHeld(), kernel.memoryHeld()]).toEqual([1, memory.pages])
        // Nobody keeps one that large.
        instances.give(image)
      }
      expect(slots.counts).toMatchObject({ made: 2 - over, passedOn: 1 })
      expect([kernel.memoriesHeld(), kernel.memoryHeld(), slots.held]).toEqual([0, 0, 0])
      expect(auditKernel(kernel)).toEqual([])
    },
  )
/** The row of the process that asks. */
const FIRST = { home: 0, pid: 1 }
test("a memory in which no program has begun is collected when somebody needs the room", () => {
  let attempts = 0
  const empty = () => new WebAssembly.Memory({ initial: 1, maximum: 64 })
  const budget = { empty, emptyFor: empty, count: () => {}, gone: () => {}, memories: 0 }
  const limits = { slots: 1, pages: 1, grown: 0, ahead: 1 }
  const slots = new Slots(budget, limits, undefined, undefined, () => {
    attempts++
    return true
  })
  const program = { runs: 1, first: { pages: 2 }, outside: { initial: 2, maximum: 64 } } as Program
  const take = (): void => {
    expect(slots.takeMemory(program, FIRST)).toBeUndefined()
    slots.tidy()
    expect(slots.takeMemory(program, FIRST)).toBeInstanceOf(WebAssembly.Memory)
  }
  take()
  slots.makeRoom()
  expect(attempts).toBe(1)
  take()
  slots.begun({ program } as Image)
  slots.makeRoom()
  expect(attempts).toBe(1)
})
test("they are made once a program has asked for one, and not again when somebody needs the room", () => {
  const asked: number[] = []
  const empty = (maximum: number) => {
    asked.push(maximum)
    return new WebAssembly.Memory({ initial: 1, maximum })
  }
  const slots = new Slots({
    empty,
    emptyFor: empty as never,
    count: () => {},
    gone: () => {},
    memories: 0,
  })
  const program = { runs: 1, first: { pages: 2 } }
  const takeFor = (outside: Program["outside"]) =>
    slots.takeMemory({ ...program, outside } as Program, FIRST)
  expect(takeFor(undefined)).toBeUndefined()
  slots.tidy()
  expect(asked).toEqual([])
  expect(takeFor({ initial: 2, maximum: 64 })).toBeUndefined()
  slots.tidy()
  expect(asked).toEqual([64, 64])
  expect(takeFor(undefined)).toBeUndefined()
  expect(takeFor({ initial: 2, maximum: 64 })).toBeInstanceOf(WebAssembly.Memory)
  // Somebody has no room.
  slots.makeRoom()
  slots.tidy()
  expect(asked).toEqual([64, 64])
  expect(takeFor({ initial: 2, maximum: 64 })).toBeUndefined()
  slots.tidy()
  expect(asked).toEqual([64, 64, 64, 64])
})
