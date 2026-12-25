/** All programs of a page have one amount of memory together. Who takes it all must not keep a shell from starting something. */
import { expect, spyOn } from "bun:test"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { P, brokenRules } from "../core.ts"
import { spareMemory } from "../../../kernel/worker/program.ts"
import type { MemoryLimits } from "../../../kernel/worker/memory-budget.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP, type Shape } from "./module.ts"
import { liveIn } from "./neighbour.ts"
import { growsShared } from "./threaded.ts"

const LIMITS: MemoryLimits = { pages: 6144, spare: 2048, small: 256, shared: 1024 }
const STEP = 256
const REST_MS = 300
const FULL = 33

/** Until it gets no more. */
const never = [Op.LOOP, VOID].concat(
  constant(STEP),
  Op.MEMORY_GROW,
  0,
  constant(-1),
  Op.I32_NE,
  Op.BR_IF,
  0,
  Op.END,
)
const sleep: Shape = {
  imports: [
    {
      module: "runtime_proc",
      name: "clock_nanosleep",
      params: [I32, I32, I32, I32],
      results: [I32],
    },
  ],
  functions: [
    {
      code: never.concat(constant(1), constant(0), constant(0), constant(0), call(0), DROP),
      export: "_start",
    },
  ],
  pages: 1,
  data: [{ at: 0, bytes: new Uint8Array(new Uint32Array([1000]).buffer) }],
}
/** Grows by `pages`, and its status is `FULL` when it may not. */
const growOnce = (pages: number): Shape => ({
  imports: [{ module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }],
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

async function withPrograms(shapes: Readonly<Record<string, Shape>>): Promise<SuspendHost> {
  const host = await bootReleased({ memory: LIMITS, diagnostic: () => {} })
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

/** A shell with 16 MiB that forks three times. */
const FORKS =
  "y=0123456789abcdef; for i in $(seq 20); do y=$y$y; done; for i in 1 2 3; do x=$(echo $i); done; echo $x ${#y}"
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
    expect((await sh(host, FORKS)).out).toBe("3 16777216\n")
    expect(most).toBeGreaterThan(0)
    expect(kernel.memoryHeld()).toBe(slots.held + left)
    older.slots.rest()
    expect([left, kernel.memoryHeld()]).toEqual([0, slots.held])

    await sh(host, FORKS)
    slots.makeRoom()
    expect([left, kernel.memoryHeld()]).toEqual([0, 0])
    isRight(host)
  },
  60_000,
)

testReleased(
  "a program that takes all it gets leaves enough for a shell, and gives it back when it is killed",
  async () => {
    const host = await withPrograms({ hog: sleep, grow: growOnce(LIMITS.pages / 2) })
    const { kernel } = host
    const before = liveIn(kernel)
    const running = Array.from({ length: 3 }, () => sh(host, "/work/hog"))
    await Bun.sleep(REST_MS)
    expect(kernel.memoryHeld()).toBeLessThanOrEqual(LIMITS.pages)
    expect(kernel.memoryHeld()).toBeGreaterThan(LIMITS.pages - LIMITS.spare - STEP)
    expect(await sh(host, "echo a | cat | cat; clear >/dev/null; echo $?")).toMatchObject({
      out: "a\n0\n",
      status: 0,
    })
    expect(await sh(host, "/work/grow; echo $?")).toMatchObject({ out: `${FULL}\n` })
    for (const slot of liveIn(kernel))
      if (!before.includes(slot)) kernel.kill(kernel.proc(slot, P.Pid), 9)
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
    const { out } = await sh(host, "/work/huge 2>/dev/null; echo $?")
    expect(["126\n", "137\n"]).toContain(out)
    expect(await sh(host, "/work/starts; /work/starts; echo $?")).toMatchObject({ out: "0\n" })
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
    const { kernel, shared, slots } = host
    const status = async (script: string): Promise<string> =>
      (await sh(host, `${script}; echo $?`)).out
    expect(await status("/work/rest")).toBe("0\n")
    // It begins with one page, so a fourth step would be too much.
    expect(await status("/work/shared")).toBe(`${Math.floor((LIMITS.shared - 1) / STEP)}\n`)
    expect(shared.held).toBe(1 + 3 * STEP)
    expect(kernel.memoryHeld()).toBe(slots.held)
    expect(await status("/work/rest")).toBe(`${FULL}\n`)
    // The next one gets the same memory, which is as large already.
    expect(await status("/work/shared")).toBe("3\n")
    expect(shared.held).toBe(1 + 3 * STEP)
    expect(brokenRules(kernel, host.files)).toEqual([])
  },
  60_000,
)

/** Shells that wait for each other, so that several need an instance at the same time. */
const NESTED =
  "( ( ( sleep 0.02; echo a ); echo b | cat ); echo c ) | cat; echo $(sleep 0.02; echo d)"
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
      const { out, status } = await sh(host, NESTED)
      ends.push(`${pages} pages: status ${status}, ${JSON.stringify(out)}`)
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
    const refuse = (): never => {
      throw refusal
    }
    const take = spyOn(host.slots, "take").mockImplementationOnce(refuse)
    const { out } = await sh(host, "/work/grow; echo $?")
    expect(out).toBe("0\n")
    expect(host.counters.starved).toBe(1)
    take.mockRestore()
  },
)
