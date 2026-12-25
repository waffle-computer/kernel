/** Programs from files in a page that has little memory left. */
import { expect, test } from "bun:test"
import { ENOMEM } from "../../../../kernel/abi/wire.ts"
import { compile } from "../../../../kernel/worker/compile.ts"
import type { MemoryLimits } from "../../../../kernel/worker/instances/memory-budget.ts"
import type { HostOptions } from "../../../../kernel/worker/options.ts"
import { SuspendHost } from "../../../../kernel/worker/suspend-host.ts"
import { rewriteInterruptsOwned } from "../../../../interrupt/rewriter-internal.ts"
import { endApp, Kernel, Signal, startErrnoOf } from "../../core.ts"
import { build } from "../../worker/module.ts"
import { type Page, pageOn } from "../page.ts"
import { RUNNABLE } from "./changes.ts"
import { ending, execs, LOOKED_AT, ONE } from "./programs.ts"
import { ApartHost, beside, boot, compileChecked, countIsRight, HANG_MS } from "./world.ts"

const KIB = 1024
const LIMITS: MemoryLimits = { pages: 1000, spare: 100, small: 256, shared: 100 }
/** What a program keeps of them after its end. */
const KEPT = 250
const ADMISSION = { admitter: async () => rewriteInterruptsOwned }

async function withPrograms(
  host: SuspendHost,
  programs: Readonly<Record<string, Uint8Array<ArrayBuffer>>>,
): Promise<Page> {
  const { files } = host
  await files.patient(() => files.makeDirs("/work"))
  for (const [name, bytes] of Object.entries(programs))
    await files.put(`/work/${name}`, bytes, RUNNABLE)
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
      compile: (id, source, checked, signal) => compile(id, source, ADMISSION, checked, signal),
    })
    const { kernel, slots } = host
    const page = await withPrograms(host, {
      large: build({ functions: [{ code: [], export: "_start" }], pages: KEPT }),
      small: ending(LOOKED_AT, bytes),
    })
    page.start("/work/large")
    expect(endOf((await page.ended())[1])).toBe(0)
    expect(slots.held).toBe(KEPT)
    // What the programs of another Worker have.
    const { memory, at } = kernel
    new Kernel(memory, at, 1).countMemory(LIMITS.pages - KEPT - free)
    page.start("/work/small")
    expect(endOf((await page.ended())[1])).toBe(LOOKED_AT)
  },
  HANG_MS,
)

/** What a program has that becomes another one, and what nobody has. */
const [OWN, FREE] = [200, 20]
test.each([
  ["", false, OWN + FREE, LOOKED_AT],
  [" in another Worker", true, OWN + FREE, LOOKED_AT],
  [" unless that is too little", false, OWN + FREE + 1, ENOMEM],
  [" unless that is too little for one in another Worker", true, OWN + FREE + 1, ENOMEM],
])(
  "a program begins in the room of the one that it replaces%s",
  async (_, isApart, pages, end) => {
    const compiled: HostOptions["compile"] = (id, source, checked, signal) =>
      compile(id, source, ADMISSION, checked, signal)
    const Host = isApart ? ApartHost : SuspendHost
    const options = { memory: LIMITS, compile: compiled, checked: true }
    const host = await boot({ Host, ...options })
    // The first program starts there, and the next one comes back here.
    if (isApart) beside(host, options, ApartHost)
    const page = await withPrograms(host, {
      first: execs("next", { pages: OWN }),
      next: ending(LOOKED_AT, KIB, { pages }),
    })
    const { memory, at } = host.kernel
    new Kernel(memory, at, 1).countMemory(LIMITS.pages - OWN - FREE)
    page.start("/work/first", { cwd: "/work" })
    expect(endOf((await page.ended())[1])).toBe(end)
  },
  HANG_MS,
)

test(
  "nobody takes the room between a program and the one that replaces it",
  async () => {
    const compiled: HostOptions["compile"] = (id, source, checked, signal) =>
      compile(id, source, ADMISSION, checked, signal)
    const host = await boot({ memory: LIMITS, compile: compiled, checked: true })
    const page = await withPrograms(host, {
      first: execs("next", { pages: OWN }),
      next: ending(LOOKED_AT, KIB, { pages: OWN + FREE }),
    })
    const { kernel } = host
    const others = new Kernel(kernel.memory, kernel.at, 1)
    others.countMemory(LIMITS.pages - OWN - FREE)
    const { starve } = kernel
    // Somebody else waits for nearly as much, and gets it as soon as it is free while this Worker waits.
    kernel.starve = (...given) => {
      starve.apply(kernel, given)
      others.reserveMemory(OWN + 1, LIMITS.pages)
    }
    page.start("/work/first", { cwd: "/work" })
    expect(endOf((await page.ended())[1])).toBe(LOOKED_AT)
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
    endApp(page.kernel, first, Signal.STOP)
    fail()
    const [pid, status] = await page.ended()
    expect([pid, endOf(status)]).toEqual([other, ENOMEM])
    endApp(page.kernel, first, Signal.CONT)
    const [last, end] = await page.ended()
    expect([last, endOf(end)]).toEqual([first, LOOKED_AT])
    expect(tries()).toBe(2)
    await isRight()
  },
  HANG_MS,
)
