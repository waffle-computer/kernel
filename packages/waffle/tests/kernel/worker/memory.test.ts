/** All programs of a page have one amount of memory together. Who takes it all must not keep a shell from starting something. */
import { expect, spyOn } from "bun:test"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { P, brokenRules } from "../core.ts"
import { spareMemory } from "../../../kernel/worker/program.ts"
import type { MemoryLimits } from "../../../kernel/worker/memory-budget.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP, type Shape } from "./module.ts"
import { liveIn } from "./neighbour.ts"

const LIMITS: MemoryLimits = { pages: 6144, spare: 2048, small: 256 }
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
  host.files.makeDirs("/work")
  for (const [name, shape] of Object.entries(shapes))
    await host.files.put(`/work/${name}`, build(shape), 0o755)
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
  return most
}
/** Starts with too little for a second shell of that size, though there is enough to save the first one. */
const almostEnough = async (): Promise<SuspendHost> => {
  const pages = (await mostOf(LARGE)) - LARGE_PAGES
  const host = await bootReleased({ memory: { pages, spare: 0, small: 0 }, diagnostic: () => {} })
  host.files.makeDirs("/work")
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
  "a shell hears that it can't fork when a program got no memory just before",
  async () => {
    const memory = { pages: LIMITS.pages, spare: 0, small: 0 }
    const host = await bootReleased({
      memory,
      diagnostic(text) {
        // From then on there is room for one more shell of that size. A fork needs a copy and an instance.
        if (text.startsWith("no instance"))
          memory.pages = host.kernel.memoryHeld() + LARGE_PAGES * 1.5
      },
    })
    host.files.makeDirs("/work")
    await host.files.put("/work/huge", build({ ...growOnce(1), pages: LIMITS.pages }), 0o755)
    const script = LARGE.replace("(read l", "/work/huge; echo $?; (read l")
    const { out, err } = await sh(host, `${script}; echo later`)
    expect({ out, err }).toEqual({
      out: "126\nlater\n",
      err: "/usr/bin/dash: 1: /work/huge: Out of memory\n/usr/bin/dash: 1: Cannot fork\n",
    })
    host.slots.makeRoom()
    isRight(host)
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
        memory: { pages, spare: 0, small: 0 },
        diagnostic: () => {},
      })
      host.files.makeDirs("/work")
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
