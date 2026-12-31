/** Files that get another length where a program has mapped them. The kernel does that in steps, and the host has to make them all. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EIO } from "../../../../core/control/errno.ts"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { Access, Open } from "../../../../kernel/abi/wire.ts"
import { AS_ITSELF, AT_POSITION } from "../../../../kernel/core/page.ts"
import { valueOf } from "../../../../kernel/core/reply.ts"
import { Answer, Step } from "../../../../kernel/core/shared-numbers.ts"
import { Unfinished } from "../../../../kernel/worker/task/unfinished.ts"
import { Busy, Pages } from "../../../../kernel/shared-memory/calls.ts"
import { handlesOf } from "../../audit/handles.ts"
import { type RustCore } from "../../core.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { LockTaken } from "../../../../kernel/tables/lock.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { CREATE, Volume } from "../disk-volume.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { fillText, resize as resizeBy, writeAt } from "../programs.ts"
import { PageSide } from "./page-side.ts"
import { evict, type FileCalls, HOME, inTwoParts, PAGE, PART, Program, short } from "./shared.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** The numbers of `mapping_resize`. */
const Action = { Begin: 1, Continue: 2, Ready: 3, Abandon: 4 } as const
const BYTES = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])

const EMPTIES = {
  access: Access.WRITE,
  follow: true,
  fdFlags: 0,
  mode: 0o600,
  flags: Open.TRUNC,
}
/** Runs before each step, and tells which ones were made. */
function watch(core: RustCore, before: (action: number) => void = () => {}): number[] {
  const made: number[] = []
  const { kernel } = core
  const { mapping_resize } = kernel as unknown as Record<string, (...words: number[]) => number>
  const watched = (caller: number, fd: number, action: number): number => {
    before(action)
    const answer = mapping_resize!(caller, fd, action)
    if (answer >= 0) made.push(action)
    return answer
  }
  Object.assign(core, { kernel: { ...kernel, mapping_resize: watched } })
  return made
}
/** How many threads keep a file for a change of its length. */
function keepers({ file }: PageSide): number {
  const { kernel } = file.h.world
  const slots = Array.from({ length: kernel.at.processes }, (_, slot) => slot)
  return slots.filter((slot) => kernel.proc(slot, P.Cuts) !== 0).length
}
/** The program gives the file a longer length, with all steps of it. */
function grow({ caller, file, calls, parts, by }: Program, size: number): void {
  expect(valueOf(calls.truncate(caller, file.fd, BigInt(size), Step.WHOLE))).toBe(1)
  const resize = parts.resizeOf(caller, file.fd)!
  let answer = 1
  while (answer === 1) answer = parts.through(by, resize.step, true)
  expect(answer).toBe(Answer.DONE)
}
const sizeOf = (file: File): number => file.h.look(PATH).size
const all = (length: number, byte: number): Uint8Array => new Uint8Array(length).fill(byte)
/** What the page reads of the file from `from` on. */
function rest(p: PageSide, from: number): number[] {
  const into = new Uint8Array(sizeOf(p.file) - from)
  expect(p.page.read(p.slot, p.fd, into, from)).toBe(into.length)
  return Array.from(into)
}

inRust("a longer file has zeros where a program had stored behind its end", () => {
  for (const size of [2 * PAGE + 5, PART, 3 * PART]) {
    const p = new PageSide(short())
    const made = watch(p.page.needed)
    expect(p.page.truncate(p.slot, p.fd, size, AS_ITSELF)).toBe(0)
    expect(made).toContain(Action.Continue)
    expect(made).not.toContain(Action.Abandon)
    expect(sizeOf(p.file)).toBe(size)
    expect(p.file.home.subarray(0, PAGE)).toEqual(all(PAGE, HOME))
    expect(rest(p, PAGE).every((byte) => byte === 0)).toBe(true)
    p.file.free()
  }
})

for (const place of [PAGE + 10, 3 * PAGE, PART - 4, PART, PART + PAGE + 1]) {
  inRust(`a write of the page behind a gap that is mapped, at ${place}`, () => {
    const p = new PageSide(short())
    const made = watch(p.page.needed)
    const free = Math.min(PART - place, BYTES.length)
    const count = free > 0 ? free : BYTES.length
    expect(p.page.write(p.slot, p.fd, BYTES, place, AS_ITSELF)).toBe(count)
    expect(sizeOf(p.file)).toBe(place + count)
    const behind = rest(p, PAGE)
    expect(behind.slice(0, place - PAGE).every((byte) => byte === 0)).toBe(true)
    expect(behind.slice(place - PAGE)).toEqual(Array.from(BYTES.subarray(0, count)))
    expect(made).toContain(Action.Ready)
    expect(keepers(p)).toBe(0)
    p.file.free()
  })
}

inRust("a write of the page behind a gap moves the position once", () => {
  const p = new PageSide(short())
  const seek = p.page.needed.kernel.seek as (...given: (number | bigint)[]) => bigint
  seek(p.page.needed.caller(p.slot), p.fd, BigInt(3 * PAGE), 0)
  p.file.busy(Busy.Take)
  expect(p.page.write(p.slot, p.fd, BYTES, AT_POSITION, AS_ITSELF)).toBe(BLOCK)
  expect(p.position).toBe(3 * PAGE)
  p.file.busy(Busy.Release)
  expect(p.page.write(p.slot, p.fd, BYTES, AT_POSITION, AS_ITSELF)).toBe(BYTES.length)
  expect(p.position).toBe(3 * PAGE + BYTES.length)
  p.file.free()
})

inRust("a long write of the page behind a gap gets there in parts", () => {
  const p = new PageSide(short())
  const bytes = Uint8Array.from({ length: PART }, (_, i) => 1 + (i % 250))
  expect(p.page.writeLong(p.slot, p.fd, bytes, 3 * PAGE, AS_ITSELF)).toBeUndefined()
  const first = p.page.write(p.slot, p.fd, bytes.subarray(0, 2 * PAGE), 3 * PAGE, AS_ITSELF)!
  expect(first).toBe(2 * PAGE)
  for (let at = first; at < bytes.length;) {
    const count = p.page.writeLong(p.slot, p.fd, bytes.subarray(at), 3 * PAGE + at, AS_ITSELF)!
    expect(count).toBeGreaterThan(0)
    at += count
  }
  expect(rest(p, 3 * PAGE)).toEqual(Array.from(bytes))
  p.file.free()
})

const changes: Record<string, (p: PageSide) => number | undefined> = {
  "a longer file": (p) => p.page.truncate(p.slot, p.fd, 3 * PAGE, AS_ITSELF),
  "a write behind a gap": (p) => p.page.write(p.slot, p.fd, BYTES, 3 * PAGE, AS_ITSELF),
}
for (const [what, change] of Object.entries(changes)) {
  inRust(
    `${what} that has to wait for the part keeps nothing, and is made as a whole`,
    async () => {
      const p = new PageSide(short())
      const free = p.file.h.head(Head.PAGES_LEFT)
      const made = watch(p.page.needed)
      p.file.busy(Busy.Take)
      expect(change(p)).toBe(BLOCK)
      expect(made.at(-1)).toBe(Action.Abandon)
      expect(p.file.h.head(Head.PAGES_LEFT)).toBe(free)
      expect(sizeOf(p.file)).toBe(PAGE)
      setTimeout(() => p.file.busy(Busy.Release), 5)
      expect(await p.turn(() => change(p)!)).toBeGreaterThanOrEqual(0)
      expect(sizeOf(p.file)).toBeGreaterThan(2 * PAGE)
      p.file.free()
    },
  )

  inRust(
    `${what} that finds the lock taken between two steps is undone before anything else`,
    () => {
      const p = new PageSide(short())
      const { h } = p.file
      const free = h.head(Head.PAGES_LEFT)
      const { mutex } = h.other.kernel
      let isFirst = true
      // The pages are there by then, and the step after them has no lock.
      p.beforeGet = () => {
        if (isFirst) expect(mutex.tryTake()).toBe(true)
        isFirst = false
      }
      expect(() => change(p)).toThrow(LockTaken)
      expect(h.head(Head.PAGES_LEFT)).toBeLessThan(free)
      expect(() => p.page.read(p.slot, p.fd, new Uint8Array(1), 0)).toThrow(LockTaken)
      mutex.drop()
      expect(p.page.read(p.slot, p.fd, new Uint8Array(1), 0)).toBe(1)
      expect(h.head(Head.PAGES_LEFT)).toBe(free)
      expect(sizeOf(p.file)).toBe(PAGE)
      expect(change(p)).toBeGreaterThanOrEqual(0)
      p.file.free()
    },
  )
}

inRust("a write behind a gap that somebody changes meanwhile gets the new one ready", () => {
  const p = new PageSide(short())
  const { core, caller, calls } = p.file.program
  const { truncate } = core.kernel as unknown as Record<string, (...given: unknown[]) => bigint>
  let isFirst = true
  const made = watch(p.page.needed, (action) => {
    if (action !== Action.Ready || !isFirst) return
    isFirst = false
    // Shorter within the part is one step.
    expect(calls.call("mapping_busy", caller, p.file.part, Busy.Take)).toBe(Answer.DONE)
    expect(truncate!(caller, p.file.fd, 5n, Step.WHOLE)).toBe(0n)
    p.file.home.fill(HOME, 5)
    expect(calls.call("mapping_busy", caller, p.file.part, Busy.Release)).toBe(Answer.DONE)
  })
  expect(p.page.write(p.slot, p.fd, BYTES, 3 * PAGE, AS_ITSELF)).toBe(BYTES.length)
  expect(made.filter((action) => action === Action.Begin)).toHaveLength(2)
  expect(
    rest(p, 5)
      .slice(0, 3 * PAGE - 5)
      .every((byte) => byte === 0),
  ).toBe(true)
  p.file.free()
})

inRust("a write whose gap somebody fills meanwhile keeps nothing of it", () => {
  const p = new PageSide(short())
  const program = new Program(p.file)
  let isFirst = true
  watch(p.page.needed, (action) => {
    if (action !== Action.Ready || !isFirst) return
    isFirst = false
    grow(program, 4 * PAGE)
  })
  const free = p.file.h.head(Head.PAGES_LEFT)
  expect(p.page.write(p.slot, p.fd, BYTES, 3 * PAGE, AS_ITSELF)).toBe(BYTES.length)
  expect(isFirst).toBe(false)
  expect(keepers(p)).toBe(0)
  expect(sizeOf(p.file)).toBe(4 * PAGE)
  expect(rest(p, 3 * PAGE).slice(0, BYTES.length)).toEqual(Array.from(BYTES))
  expect(p.page.truncate(p.slot, p.fd, PAGE, AS_ITSELF)).toBe(0)
  expect(p.file.h.head(Head.PAGES_LEFT)).toBe(free)
  p.file.free()
})

inRust("a longer file that finds the lock taken is undone before another file gets longer", () => {
  const p = new PageSide(short())
  const { h } = p.file
  const path = "/open/other"
  const fd = h.open(path, CREATE)
  expect(resizeBy(h, fd, PAGE)).toBe(0)
  const second = new File(h, fd, PART, 0, 3 * PART)
  second.run(Pages.Load)
  p.others.push(second)
  const other = p.opened(path, Access.WRITE)
  const free = h.head(Head.PAGES_LEFT)
  const { mutex } = h.other.kernel
  p.beforeGet = () => {
    p.beforeGet = () => {}
    expect(mutex.tryTake()).toBe(true)
  }
  const grow = (which: number): number => p.page.truncate(p.slot, which, 3 * PAGE, AS_ITSELF)!
  expect(() => grow(p.fd)).toThrow(LockTaken)
  const charged = free - h.head(Head.PAGES_LEFT)
  expect(charged).toBeGreaterThan(0)
  const made = watch(p.page.needed)
  expect(() => grow(other)).toThrow(LockTaken)
  expect(made).toEqual([])
  mutex.drop()
  expect(grow(other)).toBe(0)
  expect(made.slice(0, 2)).toEqual([Action.Abandon, Action.Begin])
  // Only the pages of the second one.
  expect(free - h.head(Head.PAGES_LEFT)).toBe(charged)
  expect(keepers(p)).toBe(0)
  expect(sizeOf(p.file)).toBe(PAGE)
  p.file.free()
  second.free()
})

inRust(
  "a write that takes fewer bytes than its gap is ready for keeps no page of the others",
  () => {
    const taken = (ready: number): number => {
      const p = new PageSide(short())
      const { h } = p.file
      const free = h.head(Head.PAGES_LEFT)
      const core = p.page.needed
      let isReady = false
      watch(core, (action) => void (isReady = action === Action.Ready))
      const { kernel } = core
      const { write } = kernel as unknown as FileCalls
      // As when the part has become shorter meanwhile.
      const shorter: FileCalls["write"] = (caller, fd, from, bytes, step) =>
        write(caller, fd, from, isReady ? BYTES.length : bytes, step)
      Object.assign(core, { kernel: { ...kernel, write: shorter } })
      expect(p.page.write(p.slot, p.fd, all(ready, 7), 3 * PAGE, AS_ITSELF)).toBe(BYTES.length)
      expect(keepers(p)).toBe(0)
      expect(sizeOf(p.file)).toBe(3 * PAGE + BYTES.length)
      const used = free - h.head(Head.PAGES_LEFT)
      p.file.free()
      return used
    }
    expect(taken(2 * PAGE)).toBe(taken(BYTES.length))
  },
)

/** Its last page has a few bytes. The part has them too, but in the store that page is only on the disk. */
function coldEnd(): { p: PageSide; end: number } {
  const volume = new Volume()
  const { h } = volume
  const fd = h.open(PATH, CREATE)
  const end = 2 * PAGE + 4
  expect(resizeBy(h, fd, end)).toBe(0)
  expect(writeAt(h, fd, 2 * PAGE, fillText(h, "cold"))).toBe(0)
  const file = new File(h, fd, PART)
  file.run(Pages.Load)
  expect(volume.disk.commit()).toBe(0)
  evict(volume)
  const p = new PageSide(file)
  p.serveDisk(volume)
  return { p, end }
}
for (const [what, gap, bytes] of [
  ["at the end", 0, 8],
  ["with many bytes at the end", 0, 2 * PAGE],
  ["behind a gap", PAGE, 8],
] as const) {
  inRust(
    `a write ${what} of a file whose last page is only on the disk waits for that`,
    async () => {
      const { p, end } = coldEnd()
      const place = end + gap
      const from = all(bytes, 7)
      const write = (): number => {
        const long =
          bytes > PAGE ? p.page.writeLong(p.slot, p.fd, from, place, AS_ITSELF) : undefined
        const count = long ?? p.page.write(p.slot, p.fd, from, place, AS_ITSELF)!
        // Nobody has to wait for the part while the page waits for the disk.
        if (count === BLOCK) p.file.free()
        return count
      }
      expect(write()).toBe(BLOCK)
      expect(sizeOf(p.file)).toBe(end)
      expect(await p.turn(write)).toBe(bytes)
      expect(p.turns).toBe(1)
      expect(sizeOf(p.file)).toBe(place + bytes)
      expect(keepers(p)).toBe(0)
      const shown = rest(p, 2 * PAGE)
      expect(shown.slice(0, 4)).toEqual(Array.from(new TextEncoder().encode("cold")))
      expect(shown.slice(4, 4 + gap)).toEqual(Array.from(all(gap, 0)))
      expect(shown.slice(4 + gap)).toEqual(Array.from(from))
      p.file.free()
    },
  )
}

inRust("the page makes a file of several parts shorter", () => {
  const { file, second } = inTwoParts()
  const p = new PageSide(file)
  p.others.push(second)
  expect(p.page.truncate(p.slot, p.fd, 10, AS_ITSELF)).toBe(0)
  expect(sizeOf(file)).toBe(10)
  expect(file.home.subarray(0, 10)).toEqual(all(10, HOME))
  expect(file.home.subarray(10).every((byte) => byte === 0)).toBe(true)
  expect(second.home.every((byte) => byte === 0)).toBe(true)
  file.free()
  second.free()
})

inRust(
  "an open that empties a file of several parts goes on with its steps after a wait",
  async () => {
    const { file, second } = inTwoParts()
    const p = new Program(file)
    p.others.push(second)
    const { core, by } = p
    const { h } = file
    const { slot } = h.task
    const made = watch(core)
    second.busy(Busy.Take, second.page)
    const open = (): number => core.open(slot, PATH, EMPTIES, by)!
    expect(open()).toBe(BLOCK)
    setTimeout(() => second.busy(Busy.Release, second.page), 5)
    const fd = await p.until(open)
    expect(fd).toBeGreaterThan(file.fd)
    expect(sizeOf(file)).toBe(0)
    for (const { home } of [file, second]) expect(home.every((byte) => byte === 0)).toBe(true)
    expect(made.filter((action) => action === Action.Begin)).toHaveLength(1)
    expect(made).not.toContain(Action.Abandon)
    // Nothing is left of it for the next one.
    expect(core.open(slot, PATH, { ...EMPTIES, flags: 0 }, new Unfinished(slot))).toBe(fd + 1)
    file.free()
    second.free()
  },
)

/** Whenever `isRefused` says so, nobody gets the second part. */
function refuse({ core, parts }: Program, second: File, isRefused: () => boolean): void {
  const { kernel } = core
  const { mapping_busy } = kernel as unknown as Record<string, (...words: number[]) => number>
  const refuses = (caller: number, part: number, action: number): number =>
    part === second.part && action === Busy.Take && isRefused()
      ? -EIO
      : mapping_busy!(caller, part, action)
  Object.assign(core, { kernel: { ...kernel, mapping_busy: refuses } })
  parts.calls.call = ((name: string, ...words: number[]) =>
    core.whole(() =>
      (core.kernel as unknown as Record<string, (...words: number[]) => number>)[name]!(...words),
    )) as typeof parts.calls.call
}

inRust("an open that the kernel doesn't let empty the file gives up its descriptor", () => {
  const { file, second } = inTwoParts()
  const p = new Program(file)
  p.others.push(second)
  const { core, by } = p
  const { slot } = file.h.task
  const { files, kernel: tables } = file.h.world
  const before = handlesOf(files).length
  const size = sizeOf(file)
  const { kernel } = core
  const { mapping_resize } = kernel as unknown as Record<string, (...words: number[]) => number>
  // It gives up the steps itself before it says so.
  const refuses = (caller: number, fd: number, action: number): number => {
    if (action !== Action.Continue) return mapping_resize!(caller, fd, action)
    mapping_resize!(caller, fd, Action.Abandon)
    return -EIO
  }
  Object.assign(core, { kernel: { ...kernel, mapping_resize: refuses } })
  expect(core.open(slot, PATH, EMPTIES, by)).toBe(-EIO)
  expect(sizeOf(file)).toBe(size)
  expect(handlesOf(files)).toHaveLength(before)
  expect(tables.proc(slot, P.Uses)).toBe(0)
  Object.assign(core, { kernel })
  expect(core.open(slot, PATH, { ...EMPTIES, flags: 0 }, by)).toBe(file.fd + 1)
  file.free()
  second.free()
})

inRust("an open whose file is empty by then is done when it can't get one of the parts", () => {
  const { file, second } = inTwoParts()
  const p = new Program(file)
  p.others.push(second)
  const { core, by } = p
  const { h } = file
  const { slot } = h.task
  const { files, kernel } = h.world
  const before = handlesOf(files).length
  const made = watch(core)
  let refused = 0
  refuse(p, second, () => sizeOf(file) === 0 && ++refused > 0)
  expect(core.open(slot, PATH, EMPTIES, by)).toBe(file.fd + 1)
  expect(refused).toBe(1)
  expect(made.at(-1)).toBe(Action.Abandon)
  expect(sizeOf(file)).toBe(0)
  expect(handlesOf(files)).toHaveLength(before + 1)
  expect(kernel.proc(slot, P.Uses)).toBe(0)
  file.free()
  second.free()
})
