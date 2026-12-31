/** Programs from files in a page that has little memory left. */
import { countPages, memoryCalls } from "../../given-memory.ts"
import { endApp } from "../trees.ts"
import { describe, expect, test } from "bun:test"
import { ENOMEM } from "../../../../kernel/abi/wire.ts"
import { compile } from "../../../../kernel/worker/compile.ts"
import type { MemoryLimits } from "../../../../kernel/worker/instances/memory-budget.ts"
import type { HostOptions } from "../../../../kernel/worker/options.ts"
import { SuspendHost } from "../../../../kernel/worker/suspend-host.ts"
import { rewriteInterruptsOwned } from "../../../../interrupt/rewriter-internal.ts"
import { bootWith } from "../../check.ts"
import { G, Signal } from "../../../../kernel/tables/layout.ts"
import { startErrnoOf } from "../../../../kernel/abi/child-status.ts"
import { Op } from "../../../../kernel/worker/wasm-code.ts"
import { besideHost, sceneOf } from "../../scene.ts"
import { build, call, constant } from "../../worker/module.ts"
import { threaded } from "../../worker/threaded.ts"
import { type Page, pageOn } from "../page.ts"
import { RUNNABLE } from "./changes.ts"
import { ending, execs, LOOKED_AT, ONE, spawns } from "./programs.ts"
import { ApartHost, beside, boot, compileChecked, countIsRight, HANG_MS } from "./world.ts"

const KIB = 1024
const LIMITS: MemoryLimits = { pages: 1000, spare: 100, small: 256, shared: 300 }
/** What a program keeps of them after its end. */
const KEPT = 250
/** The Worker of other programs, which no host here has. They only take room. */
const ELSEWHERE = 3
const ADMISSION = { admitter: async () => rewriteInterruptsOwned }

async function withPrograms(
  host: SuspendHost,
  programs: Readonly<Record<string, Uint8Array<ArrayBuffer>>>,
): Promise<Page> {
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  for (const [name, bytes] of Object.entries(programs)) root.put(`/work/${name}`, bytes, RUNNABLE)
  return pageOn(host)
}
/** Its status, or the errno of a program that did not start. */
const endOf = (status: number): number => startErrnoOf(status) || status >> 8

test.each([
  [300 * KIB, 0],
  [2048 * KIB, 10],
])(
  "a program of %d bytes starts with %d pages free when others are only kept",
  async (bytes, free) => {
    const host = await boot({
      memory: LIMITS,
      // An idle Worker would make empty memories, which count too.
      kept: { slots: 12, pages: 480, grown: 32, ahead: 0 },
      compile: (id, source, checked, signal) => compile(id, source, ADMISSION, checked, signal),
    })
    const { slots } = host
    const page = await withPrograms(host, {
      large: build({ functions: [{ code: [], export: "_start" }], pages: KEPT }),
      small: ending(LOOKED_AT, bytes),
    })
    page.start("/work/large")
    expect(endOf((await page.ended())[1])).toBe(0)
    expect(slots.held).toBe(KEPT)
    const { kernel: others } = await besideHost(host, ELSEWHERE)
    countPages(others, LIMITS.pages - KEPT - free)
    page.start("/work/small")
    expect(endOf((await page.ended())[1])).toBe(LOOKED_AT)
  },
  HANG_MS,
)

const compiled: HostOptions["compile"] = (id, source, checked, signal) =>
  compile(id, source, ADMISSION, checked, signal)
/** Ends at once with `LOOKED_AT`, and begins with so many pages. */
type Ends = (pages: number) => Uint8Array<ArrayBuffer>
const alone: Ends = (pages) => ending(LOOKED_AT, KIB, { pages })
/** The same for a program with threads, whose memory they share. */
const withThreads: Ends = (pages) =>
  threaded({ main: constant(LOOKED_AT).concat(call(0)), thread: [Op.UNREACHABLE], pages })

/** A program of the image can begin in the Worker of the one that it replaces, and one from a file with threads can't. */
const IN_IMAGE = "/usr/bin/next"
const NEXT = [
  ["a program from a file", alone, "next"],
  ["a program of the image", alone, IN_IMAGE],
  ["a program with threads from a file", withThreads, "next"],
  ["a program with threads of the image", withThreads, IN_IMAGE],
] as const
/** A file with the bytes of a program of the image would be that program. So the image has `next` only when `path` is there. */
const bootNext = (
  next: Uint8Array,
  path: string,
  options: Parameters<typeof boot>[0],
): Promise<SuspendHost> => {
  const bytes = path === IN_IMAGE ? next : alone(1)
  return bootWith([{ id: "next", path: IN_IMAGE, aliases: [] }], () => bytes, undefined, {
    diagnostic: () => {},
    ...options,
  })
}

/** What a program has that becomes another one, and what nobody has. */
const [OWN, FREE] = [200, 20]
describe.each(NEXT)("%s", (_what, next, path) => {
  test.each([
    ["", false, OWN + FREE, LOOKED_AT],
    [" in another Worker", true, OWN + FREE, LOOKED_AT],
    [" unless that is too little", false, OWN + FREE + 1, ENOMEM],
    [" unless that is too little for one in another Worker", true, OWN + FREE + 1, ENOMEM],
  ])(
    "begins in the room of the one that it replaces%s",
    async (_where, isApart, pages, end) => {
      const Host = isApart ? ApartHost : SuspendHost
      const options = { memory: LIMITS, compile: compiled, checked: true }
      const host = await bootNext(next(pages), path, { Host, ...options })
      // The first program starts there, and the next one comes back here.
      if (isApart) beside(host, options, ApartHost)
      const page = await withPrograms(host, {
        first: execs(path, { pages: OWN }),
        next: next(pages),
      })
      const { kernel: others } = await besideHost(host, ELSEWHERE)
      countPages(others, LIMITS.pages - OWN - FREE)
      page.start("/work/first", { cwd: "/work" })
      expect(endOf((await page.ended())[1])).toBe(end)
    },
    HANG_MS,
  )
})

test(
  "nobody takes the room between a program and the one that replaces it",
  async () => {
    const host = await boot({ memory: LIMITS, compile: compiled, checked: true })
    const page = await withPrograms(host, {
      first: execs("next", { pages: OWN }),
      next: alone(OWN + FREE),
    })
    const { kernel } = host
    const { kernel: others } = await besideHost(host, ELSEWHERE)
    countPages(others, LIMITS.pages - OWN - FREE)
    const { starve } = kernel
    const attempts: boolean[] = []
    /** How often the other Workers were asked, as they see it. */
    const asked: number[] = []
    const requests = (): number => Atomics.load(kernel.words, G.Starving)
    // Somebody else waits for nearly as much, and gets it as soon as it is free while this Worker waits.
    kernel.starve = (...given) => {
      const before = requests()
      starve.apply(kernel, given)
      asked.push(requests() - before)
      attempts.push(memoryCalls(others).reserveMemory(OWN + 1, LIMITS.pages))
    }
    const pid = page.start("/work/first", { cwd: "/work" })
    const [who, status] = await page.ended()
    expect([who, endOf(status)]).toEqual([pid, LOOKED_AT])
    expect(attempts).toContain(false)
    expect(asked).toEqual(asked.map(() => 1))
  },
  HANG_MS,
)

/** What programs larger than `LIMITS.small` may have together with all others. */
const FOR_LARGE = LIMITS.pages - LIMITS.spare
describe.each(["next", IN_IMAGE])(
  "a large program with threads at %s that replaces another one",
  (path) => {
    test.each([
      ["begins in a shared memory that grows for it", 0, LOOKED_AT],
      ["hears before that such a memory may not grow as much", 1, ENOMEM],
    ])(
      "%s",
      async (_, tooMuch, end) => {
        const [had, wanted] = [290, 300]
        const next = withThreads(wanted)
        const options = { memory: LIMITS, compile: compiled, checked: true }
        const host = await bootNext(next, path, options)
        const page = await withPrograms(host, {
          before: withThreads(had),
          first: execs(path, { pages: LIMITS.spare }),
          next,
        })
        page.start("/work/before")
        expect(endOf((await page.ended())[1])).toBe(LOOKED_AT)
        expect(host.kernel.sharedHeld()).toBe(had)
        // Beside the first program there would be no room for what the memory lacks, not even for a small one.
        const { kernel: others } = await besideHost(host, ELSEWHERE)
        countPages(others, FOR_LARGE - wanted + tooMuch)
        page.start("/work/first", { cwd: "/work" })
        expect(endOf((await page.ended())[1])).toBe(end)
      },
      HANG_MS,
    )
  },
)

test(
  "a program starts another one, whenever somebody else asks for too much meanwhile",
  async () => {
    const options = { memory: LIMITS, compile: compiled, checked: true }
    const host = await boot({ Host: ApartHost, ...options })
    const page = await withPrograms(host, { first: spawns("next"), next: alone(1) })
    // What somebody asks for counts until it is clear that it is too much. Here that lies over one look of these Workers.
    let [looks, disturbed] = [0, 0]
    for (const { kernel } of [host, beside(host, options, ApartHost)]) {
      const held = kernel.memoryHeld.bind(kernel)
      kernel.memoryHeld = () => held() + (looks++ === disturbed ? LIMITS.pages : 0)
    }
    for (; looks >= disturbed; disturbed++) {
      looks = 0
      page.start("/work/first", { cwd: "/work" })
      expect([disturbed, endOf((await page.ended())[1])]).toEqual([disturbed, LOOKED_AT])
    }
    expect(disturbed).toBeGreaterThan(2)
  },
  HANG_MS,
)

class Waited extends SuspendHost {
  /** How often a process has begun to wait for a program. */
  waits = 0
  protected override waitFor(...given: Parameters<SuspendHost["waitFor"]>): number {
    this.waits++
    return super.waitFor(...given)
  }
}
/** Two processes wait for one program in another Worker than the one that was asked. Its first compiler finds no memory once `fail` is called. */
async function twoWait() {
  const host = await boot({ Host: ApartHost, compile: compileChecked, checked: true })
  const gate = Promise.withResolvers<void>()
  let tries = 0
  const second = beside(
    host,
    {
      checked: true,
      compile: async (...given) => {
        if (tries++ > 0) return compileChecked(...given)
        await gate.promise
        throw new RangeError("Out of memory")
      },
    },
    Waited,
  ) as Waited
  const page = await withPrograms(host, { one: ONE })
  const pids: number[] = []
  while (pids.length < 2) {
    pids.push(page.start("/work/one"))
    while (second.waits < pids.length) await Bun.sleep(1)
  }
  return {
    page,
    pids: pids as [number, number],
    fail: () => gate.resolve(),
    tries: () => tries,
    isRight: () => countIsRight([host, second]),
  }
}
test(
  "when there is no memory to compile a program, only one of two that wait for it ends",
  async () => {
    const { page, fail, tries, isRight } = await twoWait()
    fail()
    const ends = [await page.ended(), await page.ended()].map(([, status]) => endOf(status))
    expect(ends.toSorted((a, b) => a - b)).toEqual([ENOMEM, LOOKED_AT])
    expect(tries()).toBe(2)
    await isRight()
  },
  HANG_MS,
)
test(
  "one that stands still until another has heard that there was no memory compiles its program again",
  async () => {
    const { page, pids, fail, tries, isRight } = await twoWait()
    const [first, other] = pids
    expect(endApp(page.kernel, first, Signal.STOP)).toBe(0)
    fail()
    const [pid, status] = await page.ended()
    expect([pid, endOf(status)]).toEqual([other, ENOMEM])
    expect(endApp(page.kernel, first, Signal.CONT)).toBe(0)
    const [last, end] = await page.ended()
    expect([last, endOf(end)]).toEqual([first, LOOKED_AT])
    expect(tries()).toBe(2)
    await isRight()
  },
  HANG_MS,
)
