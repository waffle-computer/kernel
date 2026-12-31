/** One word of a thread says which file a call of several steps is changing, and what owns that: a `truncate` by its name that has cut a
 * part, or a resize that has charged pages. These cases have both, or two of the second kind. */
import { Open } from "../../../../kernel/abi/wire.ts"
import { valueOf } from "../../../../kernel/core/reply.ts"
import { Step } from "../../../../kernel/core/shared-numbers.ts"
import { PAGE, PAGE_WORDS, STEP_LOOKS, STEP_PAGES } from "../../../../kernel/tables/store.ts"
import { endProcess } from "../../processes.ts"
import { makeWorld, type World } from "../../world.ts"
import { TimedCore } from "../checked.ts"
import { type Findings, fileRow } from "../findings.ts"
import { keptBy, Owner } from "../kept-length.ts"
import { close, open, truncate } from "../programs.ts"
import { byDescriptor, callerOf, isDropped, stopsAfter } from "./abandoned.ts"
import { Lost, PART, PIECE } from "./host.ts"
import { leaveForeign } from "./lost-write.ts"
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

function keeps(s: Scene, what: string, owner: string, path?: string): void {
  const kept = keptBy(s.h.world.kernel, s.h.task.slot)
  s.f.equal(`${what}: what the thread keeps`, kept.owner, owner)
  if (path) s.f.equal(`${what}: which file`, kept.row, fileRow(s.h, path))
}

/** What the same thread does with an empty mapped file, while it still keeps the first one. */
interface Next {
  readonly before?: (b: Scene) => void
  readonly act: (b: Scene) => void
}
export const OTHER_PATH = "/open/other"
/** Behind the parts of the first file. */
export const PLACE = 10
const growsAll = (b: Scene): void => {
  b.f.equal("the other file: grow", b.resize(BOTH), 0)
  b.shows("the other file", 0, BOTH, 0)
}
const nexts: Readonly<Record<string, Next>> = {
  "grows another": { act: growsAll },
  // No step of this charges a page.
  "grows another that has its pages": {
    before: (b) => reserveBehind(b, 2 * PAGES_OF_PART),
    act: growsAll,
  },
  "cuts another": {
    before: growsAll,
    act: (b) => b.f.equal("the other file: shrink", b.resize(PIECE), 0),
  },
  "writes far behind the end of another": {
    act: (b) => {
      b.f.equal("the other file: write", b.host.write(b.fd, BOTH - 1, filled(1, NEW)), 1)
      b.shows("the gap of the other file", 0, BOTH - 1, 0)
    },
  },
  "gives another up": {
    act: (b) => b.f.equal("the other file: give up", b.host.givenUp(b.fd, BOTH), 0),
  },
  "grows another by its path": {
    act: (b) => b.f.equal("the plain file", makesPlain(b), 0),
  },
}

/** The page stops without a word when somebody has the lock. Then the same thread changes another file, and nobody lets go between. */
export function thenAnother(f: Findings): void {
  for (const [name, next] of Object.entries(nexts))
    for (const from of [100, PIECE]) {
      let at = 1
      while (anotherAfter(f, name, next, from, at)) at++
      f.isTrue(`${name}: it took steps`, at > 3)
    }
  // One change can't free so many.
  const world = makeWorld(false, MANY_PAGES)
  const isStopped = anotherAfter(f, "many pages", nexts["grows another"]!, PIECE, 3, world)
  f.isTrue("many pages: it stops", isStopped)
}
/** Answers whether the first call was still under way after `at` steps. */
function anotherAfter(
  f: Findings,
  name: string,
  { before, act }: Next,
  from: number,
  at: number,
  world?: World,
): boolean {
  const s = new Scene(f, { bytes: from, world })
  leaveBehindEnd(s, from)
  const { h } = s
  const { slot } = h.task
  f.equal("the plain file", makesPlain(s), 0)
  const other = new Scene(f, { world: h.world, path: OTHER_PATH, place: PLACE })
  const { left } = s
  before?.(other)
  if (world) reserveBehind(s, 2 * STEP_PAGES)
  const isStopped = stopsAfter(at, s, callerOf(s), byDescriptor)
  const what = `${name}, from ${from}, after step ${at}`
  if (isStopped) {
    act(other)
    keeps(s, what, Owner.Nothing)
    f.equal("the other file: empty", other.resize(0), 0)
    isDropped(s, what, from, left, slot)
  }
  other.close()
  s.finish()
  return isStopped
}

export const LONG = "/open/long"
/** One change can't look at so many places, so a cut of it takes two. */
export function makeLong({ f, h, host }: Scene): void {
  const { calls, caller } = host
  const fd = open(h, LONG, Open.CREAT)
  for (let at = 0; at <= STEP_LOOKS + PAGE_WORDS; at += PAGE_WORDS) {
    const reply = calls.write(caller, fd, at * PAGE, 1, Step.WHOLE)
    f.equal("one byte of the long file", valueOf(reply), 1)
  }
  f.equal("close the long file", close(h, fd), 0)
}
/** Runs `act` between the two steps of a `truncate` by its path. */
function betweenCuts(s: Scene, act: () => void): number {
  const { core } = s.h.world.kernel
  if (!(core instanceof TimedCore)) throw new Error("no clock for the cut")
  core.afterFirstStep(act)
  return truncate(s.h, LONG, 1)
}

/** What can happen to the mapped file next. Each gives back all that is behind its end. */
const lasts: Readonly<Record<string, (s: Scene) => void>> = {
  "the same length again": (s) => {
    s.f.equal("the same length", s.resize(PIECE), 0)
    s.finish()
  },
  "a longer file, and then none": (s) => {
    s.f.equal("grow", s.resize(BOTH), 0)
    s.shows("longer", PIECE, BOTH, 0)
    s.mapped.unmap()
    s.shows("longer, and not mapped", PIECE, BOTH, 0)
    s.f.equal("shrink", s.resize(0), 0)
    s.finish()
  },
  "the last release": (s) => {
    s.h.unlink(PATH)
    s.finish()
  },
  "the end of its process": (s) => {
    s.mapped.unmap()
    s.h.unlink(PATH)
    endProcess(s.h.world.kernel, s.h.task.slot, 0)
    s.f.isWhole(s.h)
  },
}
/** All that a growth to `BOTH` can charge: the pages of both parts behind the end, and the first page of the map. */
const MOST = 2 * PAGES_OF_PART - PIECE / PAGE + 1

interface Pages {
  readonly isStopped: boolean
  /** That files can have, after the cut and at the end. */
  readonly after: number
  readonly atEnd: number
}
/** A handler between two steps of a long `truncate` makes a mapped file longer, and stops after so many steps. With 0 it does nothing. */
function stopsInHandler(f: Findings, last: (s: Scene) => void, at: number): Pages {
  const s = new Scene(f, { bytes: PIECE, before: leaveForeign })
  leaveBehindEnd(s, PIECE)
  makeLong(s)
  const { h, host } = s
  let [came, isStopped] = [false, false]
  const cut = betweenCuts(s, () => {
    came = true
    // What the host does before a handler.
    f.equal("let go", host.calls.let_go(host.caller), 0)
    keeps(s, "before the handler", Owner.ToCut, LONG)
    if (at > 0) isStopped = stopsAfter(at, s, callerOf(s), byDescriptor)
    f.equal("let go of the second one", host.calls.let_go(host.caller), 0)
    keeps(s, "after the handler", Owner.ToCut, LONG)
  })
  f.isTrue("the handler ran", came)
  f.equal("the long cut", cut, 0)
  keeps(s, "at the end", Owner.Nothing)
  f.equal("the long file", h.look(LONG).size, 1)
  f.equal("the mapped file", s.size, at === 0 || isStopped ? PIECE : BOTH)
  s.shows("its old bytes", 0, PIECE, OLD)
  const after = s.left
  last(s)
  return { isStopped, after, atEnd: s.left }
}
export function besideCut(f: Findings): void {
  for (const [name, last] of Object.entries(lasts)) {
    const without = stopsInHandler(f, last, 0)
    let most = 0
    for (let at = 1; f.wrong.length === 0; at++) {
      const { isStopped, after, atEnd } = stopsInHandler(f, last, at)
      f.equal(`${name}, stopped after step ${at}: pages at the end`, atEnd, without.atEnd)
      if (!isStopped) break
      most = Math.max(most, without.after - after)
    }
    f.equal(`${name}: the most pages that stayed`, most, MOST)
  }
}

/** A handler jumps out of the long cut. The thread keeps that file then, until its next `truncate` by a path. */
export function jumpsOut(s: Scene): void {
  const jump = (): never => {
    throw new Lost()
  }
  try {
    betweenCuts(s, jump)
    s.f.isTrue("it has jumped", false)
  } catch (error) {
    if (!(error instanceof Lost)) throw error
  }
  s.f.equal("let go", s.host.calls.let_go(s.host.caller), 0)
  keeps(s, "after the jump", Owner.ToCut, LONG)
}
export function afterJump(f: Findings): void {
  const s = new Scene(f, { bytes: PIECE })
  leaveBehindEnd(s, PIECE)
  makeLong(s)
  jumpsOut(s)
  f.equal("grow", s.resize(BOTH), 0)
  s.shows("the mapped file", PIECE, BOTH, 0)
  keeps(s, "after the growth", Owner.ToCut, LONG)
  f.equal("the next cut", makesPlain(s), 0)
  keeps(s, "after the next cut", Owner.Nothing)
  s.finish()
}
