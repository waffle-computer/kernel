/** A call that changes the length of a mapped file never comes back from a wait between two of its steps. Its state was in the program,
 * so the kernel has to find by itself what the call has charged. */
import { strict as assert } from "node:assert"
import { answerOf, valueOf } from "../../../../kernel/core/reply.ts"
import { Access } from "../../../../kernel/abi/wire.ts"
import { Answer, OpenHow, Step } from "../../../../kernel/core/shared-numbers.ts"
import { Errno, P, PAGE_OWNER, THREAD_OVER } from "../../../../kernel/tables/layout.ts"
import { DIRECT_PAGES, InodeField, PAGE, STEP_PAGES } from "../../../../kernel/tables/store.ts"
import { type Task } from "../../../../kernel/worker/task/task.ts"
import { endProcess, setProcessWord } from "../../processes.ts"
import { makeWorld, newWorker, OTHER, type World } from "../../world.ts"
import { type Findings, fileRow } from "../findings.ts"
import { childOf, thread } from "../relatives.ts"
import { Volume } from "../disk-volume.ts"
import { keptBy, Owner, wordOf } from "../kept-length.ts"
import { Host, Lost, Need, PART, PIECE } from "./host.ts"
import {
  filled,
  leaveBehindEnd,
  makesPlain,
  MANY_PAGES,
  NEW,
  OLD,
  PAGES_OF_PART,
  PATH,
  reserveBehind,
  Scene,
} from "./scene.ts"

const BOTH = 2 * PART
/** Stands for the file that a `truncate` by its path keeps. */
const KEPT = -1

/** `truncate`, as its first step leaves it. Only a bridge can call that one. */
export function byPath(s: Scene, host: Host, slot: number, size: number): number {
  const { h, fd, f } = s
  const { kernel, files, at } = h.world
  f.equal("ask", valueOf(host.calls.truncate(host.caller, fd, BigInt(size), Step.WHOLE)), 1)
  f.equal("tag", host.tag, Need.Resize)
  const row = fileRow(h, s.path)
  setProcessWord(kernel, slot, P.Cuts, wordOf({ toCut: row }))
  files.w[at.inode + row * InodeField.WORDS + InodeField.OPENS]! += 1
  return host.steppedResize(KEPT).errno
}

export interface Caller {
  readonly host: Host
  readonly slot: number
  readonly fd: number
}
type Grow = (s: Scene, by: Caller, size: number) => number
export const byDescriptor: Grow = (_, { host, fd }, size) => host.resize(fd, size)
const FAR = "a far pwrite"
const ways: Readonly<Record<string, Grow>> = {
  ftruncate: byDescriptor,
  [FAR]: (_, { host, fd }, size) => host.write(fd, size - 1, filled(1, 0)) - 1,
  truncate: (s, { host, slot }, size) => byPath(s, host, slot, size),
}
/** How long the file is, and how long it would be. The first ones need no page of the map. */
const lengths = [
  [100, 3 * PAGE],
  [2 * PAGE, DIRECT_PAGES * PAGE],
  [PIECE, BOTH],
] as const
interface Ground {
  readonly world: World
  /** Pages that were cut off before they were saved are free after the next save. */
  readonly settle: () => void
}
const grounds: Readonly<Record<string, () => Ground>> = {
  "in memory": () => ({ world: makeWorld(false), settle: () => {} }),
  saved() {
    const { h, disk } = new Volume()
    return { world: h.world, settle: () => assert.equal(disk.commit(), 0) }
  },
}
export const callerOf = (s: Scene): Caller => ({ host: s.host, slot: s.h.task.slot, fd: s.fd })

/** Whether the call was still under way after `at` steps. It never goes on then. */
export function stopsAfter(at: number, s: Scene, by: Caller, grow: Grow, size = BOTH): boolean {
  by.host.between = (steps) => {
    if (steps === at) throw new Lost()
  }
  try {
    s.f.equal("the call", grow(s, by, size), 0)
    return false
  } catch (error) {
    if (!(error instanceof Lost)) throw error
    return true
  } finally {
    by.host.between = undefined
  }
}
/** The file is as before, and somebody can change its length again. */
export function isDropped(s: Scene, what: string, from: number, left: number, slot: number): void {
  const { f, h } = s
  f.equal(`${what}: length`, s.size, from)
  f.equal(`${what}: pages that files can have`, s.left, left)
  f.equal(`${what}: what the thread keeps`, keptBy(h.world.kernel, slot).owner, Owner.Nothing)
  f.equal(`${what}: grow`, s.resize(BOTH), 0)
  s.shows(`${what}: the old bytes`, 0, from, OLD)
  s.shows(`${what}: the rest`, from, BOTH, 0)
  f.equal(`${what}: shrink`, s.resize(1), 0)
  f.equal(`${what}: grow once more`, s.resize(BOTH), 0)
  s.shows(`${what}: the rest after that`, 1, BOTH, 0)
}

interface Ending {
  readonly name: string
  /** Runs before the file is there. */
  readonly before?: (s: Scene["h"]) => Task
  /** Who makes the call. */
  readonly by: (s: Scene, child: Task | undefined) => Caller
  readonly end: (s: Scene, by: Caller) => void
}
const JUMP = "a handler that jumps out"
const endings: readonly Ending[] = [
  {
    name: JUMP,
    by: callerOf,
    end: ({ f }, { host }) => f.equal("let go", host.calls.let_go(host.caller), 0),
  },
  {
    name: "a thread that ends",
    by: (s) => {
      const slot = thread(s.h, s.h.task, true)
      return { host: new Host(s.host.core, slot, s.mapped.homes), slot, fd: s.fd }
    },
    end: ({ h }, { slot }) => endProcess(h.world.kernel, slot, THREAD_OVER),
  },
  {
    name: "a process that ends",
    before: (h) => childOf(h, h.task),
    by: (s, child) => inChild(s, child!, s.host),
    end: ({ h }, { slot }) => endProcess(h.world.kernel, slot, 0),
  },
  {
    name: "a Worker that is gone",
    before: (h) => childOf(h, h.task, OTHER),
    by: (s, child) => inChild(s, child!, s.peer()),
    end: buries,
  },
]
/** The child has the file open too, and no mapping of its own. */
function inChild(s: Scene, { slot }: Task, { core }: Host): Caller {
  const host = new Host(core, slot, s.mapped.homes)
  const name = new TextEncoder().encode(PATH)
  core.stage.set(name)
  const how = OpenHow.FOLLOW | Access.READ | Access.WRITE
  const fd = host.calls.open_staged(host.caller, 0, how, 0, name.length)
  assert.ok(fd >= 0, `open: ${fd}`)
  return { host, slot, fd }
}
function buries({ h, f }: Scene): void {
  const { kernel, at, tasks } = h.world
  const { core } = newWorker(kernel.memory, at, PAGE_OWNER, tasks).kernel
  assert.ok(core)
  f.equal("condemn", core.condemn(OTHER), true)
  f.equal("bury", core.bury(OTHER), true)
}

/** A call that ends between any two of its steps leaves nothing charged. */
export function abandoned(f: Findings): void {
  const calls = Object.entries(ways).flatMap(([name, grow]) =>
    lengths.map(([from, to]) => ({
      name: `${name} from ${from} to ${to}`,
      from,
      grow: (s: Scene, by: Caller) => grow(s, by, to),
    })),
  )
  for (const ending of endings)
    for (const [place, make] of Object.entries(grounds))
      for (const { name, from, grow } of calls)
        everyStep(f, `${ending.name}, ${name}, ${place}`, ending, make, grow, from)
}
function everyStep(
  f: Findings,
  name: string,
  ending: Ending,
  make: () => Ground,
  grow: Grow,
  from: number,
): void {
  let hasCharged = false
  for (let at = 1; f.wrong.length === 0; at++) {
    let child: Task | undefined
    const before = (h: Scene["h"]): void => void (child = ending.before?.(h))
    const { world, settle } = make()
    const s = new Scene(f, { bytes: from, world, before })
    leaveBehindEnd(s, from)
    const by = ending.by(s, child)
    settle()
    const { left } = s
    if (!stopsAfter(at, s, by, grow)) {
      f.isTrue(`${name}: pages were charged`, hasCharged)
      console.log(`${name}: ${at - 1} places to stop`)
      s.finish()
      return
    }
    hasCharged ||= s.left < left
    const { owner } = keptBy(world.kernel, by.slot)
    ending.end(s, by)
    // A `truncate` by its path that has charged nothing yet keeps its file, as an ordinary one does. The next one ends that.
    if (ending.name === JUMP && owner === Owner.ToCut) f.equal("the next", makesPlain(s), 0)
    settle()
    isDropped(s, `${name}, after step ${at}`, from, left, by.slot)
    s.finish()
  }
}

/** The handler returns. The call has lost what it had charged, and still does all of its work. */
export function goesOn(f: Findings): void {
  for (const [name, grow] of Object.entries(ways))
    for (const [from, to] of [
      [PIECE, BOTH],
      [BOTH, PIECE],
    ] as const) {
      if (to < from && name === FAR) continue
      for (let at = 1; returnsAfter(f, name, grow, from, to, at); at++) continue
    }
}
function returnsAfter(
  f: Findings,
  name: string,
  grow: Grow,
  from: number,
  to: number,
  at: number,
): boolean {
  const s = new Scene(f, { bytes: from })
  leaveBehindEnd(s, from)
  const { host } = s
  let [came, isAnew] = [false, false]
  host.between = (steps) => {
    if (steps !== at) return
    came = true
    // A path counts again when the pages have gone. Nothing has changed by then, so the bridge begins that call anew.
    const { owner } = keptBy(s.h.world.kernel, s.h.task.slot)
    isAnew = name === "truncate" && owner === Owner.Charged
    f.equal("let go", host.calls.let_go(host.caller), 0)
  }
  const by = callerOf(s)
  const call = (): number => grow(s, by, to)
  const what = `${name} from ${from} to ${to}, a handler after step ${at}`
  const errno = call()
  f.equal(what, errno, isAnew ? -Errno.BADF : 0)
  if (isAnew) f.equal(`${what}, anew`, call(), 0)
  f.equal(`${what}: length`, s.size, to)
  s.shows(`${what}: the old bytes`, 0, Math.min(from, to), OLD)
  s.shows(`${what}: the rest`, Math.min(from, to), to, 0)
  f.equal(`${what}: grow`, s.resize(BOTH + PART), 0)
  s.shows(`${what}: behind that`, to, BOTH + PART, 0)
  s.finish()
  return came
}

/** Another thread is about to show pages that go with the abandoned call. */
export function besideAnother(f: Findings): void {
  for (let at = 1; ; at++) {
    const s = new Scene(f, { bytes: PIECE })
    leaveBehindEnd(s, PIECE)
    const slot = thread(s.h, s.h.task, true)
    const host = new Host(s.host.core, slot, s.mapped.homes)
    const { left } = s
    let came = false
    host.between = (steps) => {
      if (steps !== at) return
      came = stopsAfter(2, s, callerOf(s), byDescriptor)
      f.equal("let go", s.host.calls.let_go(s.host.caller), 0)
    }
    f.equal(`a call beside it, step ${at}`, host.resize(s.fd, BOTH), 0)
    host.between = undefined
    const map = 1
    const charged = 2 * PAGES_OF_PART - PIECE / PAGE + map
    f.equal(`charged, step ${at}`, left - s.left, charged)
    s.shows(`beside it, step ${at}`, PIECE, BOTH, 0)
    endProcess(s.h.world.kernel, slot, THREAD_OVER)
    s.finish()
    if (!came) return
  }
}

/** Another thread makes the file as long as this call would, stores in it, and cuts it to the length from before. It has not cleared the
 * parts that are mapped yet. This call has, but before that thread stored there. */
export function storedAndCut(f: Findings): void {
  let at = 1
  while (cutsBeside(f, at)) at++
  f.isTrue("it took steps", at > 3)
}
function cutsBeside(f: Findings, at: number): boolean {
  const s = new Scene(f, { bytes: PIECE })
  const slot = thread(s.h, s.h.task, true)
  const host = new Host(s.host.core, slot, s.mapped.homes)
  let came = false
  host.between = (steps) => {
    if (steps !== at || s.size === BOTH) return
    came = true
    f.equal("the other one grows it", s.resize(BOTH), 0)
    leaveBehindEnd(s, PIECE)
    s.host.between = () => {
      if (s.size === PIECE) throw new Lost()
    }
    assert.throws(() => s.resize(PIECE), Lost)
    s.host.between = undefined
  }
  f.equal(`stored and cut, step ${at}`, host.resize(s.fd, BOTH), 0)
  host.between = undefined
  f.equal(`stored and cut, step ${at}: length`, s.size, BOTH)
  s.shows(`stored and cut, step ${at}: what is left`, 0, PIECE, OLD)
  s.shows(`stored and cut, step ${at}: the rest`, PIECE, BOTH, 0)
  endProcess(s.h.world.kernel, slot, THREAD_OVER)
  s.finish()
  return came
}

/** One change can't free so many pages. */
export function manyPages(f: Findings): void {
  const s = new Scene(f, { bytes: PIECE, world: makeWorld(false, MANY_PAGES) })
  const { left, host } = s
  reserveBehind(s, 2 * STEP_PAGES)
  f.isTrue("many pages", left - s.left >= 2 * STEP_PAGES)
  f.isTrue("it stops", stopsAfter(3, s, callerOf(s), byDescriptor))
  f.equal("let go", host.calls.let_go(host.caller), 0)
  isDropped(s, "many pages", PIECE, left, s.h.task.slot)
  // Whoever lets go again has nothing to do.
  f.equal("let go again", host.calls.let_go(host.caller), Answer.DONE)
  const reply = host.calls.write(host.caller, s.fd, 0, filled(1, NEW).length, Step.WHOLE)
  f.isTrue("a write goes on", answerOf(reply) >= Answer.NEEDS)
  s.finish()
}

/** A stopped allocation has left pages in the map, and that is only on disk by now. */
export function besideMapOnDisk(f: Findings): void {
  for (let at = 1; f.wrong.length === 0; at++) {
    const volume = new Volume()
    const s = new Scene(f, { bytes: 100, parts: [0], world: volume.h.world })
    const { store, at: layout } = s.h.world
    const row = layout.inode + fileRow(s.h, PATH) * InodeField.WORDS
    const letGo = (): void => {
      f.equal("save", volume.disk.commit(), 0)
      const { pages } = layout
      for (let time = 0; time < 3; time++) volume.core.letPagesGo(0, pages, pages)
    }
    // Less than two batches, so that the first one is the last.
    reserveBehind(s, 60)
    letGo()
    f.isTrue("the map is only on disk", store[row + InodeField.INDIRECT]! < 0)
    s.host.serve = () => volume.disk.serveLoads()
    const { left } = s
    const isStopped = stopsAfter(at, s, callerOf(s), byDescriptor, DIRECT_PAGES * PAGE)
    f.equal("let go", s.host.calls.let_go(s.host.caller), 0)
    if (isStopped) {
      const from = row + InodeField.DIRECT
      const behind = store.slice(from + 1, from + DIRECT_PAGES)
      f.equal(`pages behind the end after step ${at}`, behind.join(), behind.fill(0).join())
      f.equal("length", s.size, 100)
      letGo()
      f.isTrue(`pages that files can have after step ${at}`, s.left >= left)
      f.equal("grow", s.resize(DIRECT_PAGES * PAGE), 0)
    }
    s.shows(`after step ${at}`, 100, DIRECT_PAGES * PAGE, 0)
    s.finish()
    if (!isStopped) return
  }
}

/** The bytes that a write has got ready for don't all come. */
export function writesFewer(f: Findings): void {
  const s = new Scene(f, { bytes: 100, parts: [0] })
  const { host, left } = s
  const start = 2 * PAGE
  f.equal("the write", host.writeFewer(s.fd, start, filled(2 * PAGE, NEW), 1), 1)
  f.equal("let go", host.calls.let_go(host.caller), 0)
  f.equal("length", s.size, start + 1)
  f.equal("charged", left - s.left, 2)
  s.shows("the gap", 100, start, 0)
  s.shows("the byte", start, start + 1, NEW)
  s.finish()
}
