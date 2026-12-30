/** A handler runs between two steps of a call that changes the length of a file. When the call goes on, another file can be where it looks
 * for its own one. Nothing of that file may change, and what was charged for the first one is given back. */
import { DupFlag } from "../../../../kernel/core-ts/combined/core/five.ts"
import { Open } from "../../../../kernel/abi/wire.ts"
import {
  Errno,
  InodeField,
  newStat,
  PAGE,
  ROOT_INO,
  STEP_PAGES,
  type Task,
  THREAD_OVER,
} from "../../core.ts"
import { endProcess } from "../../processes.ts"
import { makeWorld } from "../../world.ts"
import type { Findings } from "../findings.ts"
import { keptBy, Owner } from "../kept-file.ts"
import { close, dupTo, open, pipe, symlink, unlink } from "../programs.ts"
import { secondThread } from "../relatives.ts"
import { as } from "../stopped-sockets.ts"
import { byDescriptor, byPath, callerOf, isDropped, stopsAfter } from "./abandoned.ts"
import { PART, PIECE } from "./host.ts"
import { jumpsOut, LONG, makeLong, OTHER_PATH, PLACE } from "./kept.ts"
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
const ONE = filled(1, NEW)
/** More than two edits can free. */
const MANY = 2 * STEP_PAGES + 88

interface Change {
  readonly from: number
  /** Pages of the tables. */
  readonly room?: number
  readonly to: number
  readonly act: (s: Scene) => number
  readonly answer: number
}
const changes: Readonly<Record<string, Change>> = {
  "a growth": { from: PIECE, to: BOTH, act: (s) => s.resize(BOTH), answer: 0 },
  "a shrink": { from: BOTH, to: PIECE, act: (s) => s.resize(PIECE), answer: 0 },
  "a long shrink": {
    from: MANY * PAGE,
    room: 2 * MANY_PAGES,
    to: PIECE,
    act: (s) => s.resize(PIECE),
    answer: 0,
  },
  "a write behind a gap": {
    from: PIECE,
    to: BOTH,
    act: ({ host, fd }) => host.write(fd, BOTH - 1, ONE),
    answer: 1,
  },
}

/** Where a file is in the tables. For a link that is not its target. */
function rowOf({ h }: Scene, path: string): number {
  const stat = newStat()
  if (h.world.files.stat(ROOT_INO, path, false, stat) !== 0) throw new Error(`no ${path}`)
  return stat.row
}
/** All that the tables say about a file itself: its length, its times and its pages. */
function wordsOf(s: Scene, row: number): string {
  const { store, at } = s.h.world
  const from = at.inode + row * InodeField.WORDS
  return store.slice(from, from + InodeField.WORDS).join()
}

interface Other {
  readonly fd: number
  /** What nobody may change. */
  readonly look: () => string
  readonly close: () => void
}
const SAME = "a mapped file that looks the same"
const READER = "/open/reader"
const LINK = "/open/link"
const TARGET = "a/file/that/nobody/has"
const others: Readonly<Record<string, (s: Scene, bytes: number) => Other>> = {
  "a link itself"(s) {
    const { h, f } = s
    f.equal("make the link", symlink(h, TARGET, LINK), 0)
    const fd = h.open(LINK, { nofollow: true, flags: Open.PATH })
    const row = rowOf(s, LINK)
    return {
      fd,
      look: () => `${String(h.world.files.readlink(ROOT_INO, LINK))} ${wordsOf(s, row)}`,
      close: () => f.equal("close the link", close(h, fd), 0),
    }
  },
  "a file that is only read"(s, bytes) {
    const { h, f, host } = s
    const made = open(h, READER, Open.CREAT)
    host.writeAll(made, 0, filled(bytes, OLD))
    f.equal("close the writer", close(h, made), 0)
    const fd = open(h, READER)
    const row = rowOf(s, READER)
    return {
      fd,
      look: () => wordsOf(s, row),
      close: () => f.equal("close the reader", close(h, fd), 0),
    }
  },
  "a pipe"(s) {
    const { h, f } = s
    f.equal("make the pipe", pipe(h), 0)
    const [fd, end] = [s.fd + 1, s.fd + 2]
    return {
      fd,
      look: () => "",
      close: () => f.equal("close the pipe", close(h, fd) || close(h, end), 0),
    }
  },
  [SAME](s, bytes) {
    const twin = new Scene(s.f, { bytes, world: s.h.world, path: OTHER_PATH, place: PLACE })
    leaveBehindEnd(twin, bytes)
    const [row, mine] = [rowOf(twin, OTHER_PATH), rowOf(s, PATH)]
    const { store, at } = s.h.world
    s.f.equal("losses of pages", store[at.losses + row], store[at.losses + mine])
    const homes = twin.homes.map(({ bytes: now }) => ({ now, before: now.slice() }))
    const isSame = (): boolean =>
      homes.every(({ now, before }) => now.every((byte, at) => byte === before[at]))
    return {
      fd: twin.fd,
      look: () => `${isSame()} ${wordsOf(twin, row)}`,
      close: () => twin.close(),
    }
  },
}

/** The file has this length, the one from before the call or a shorter one, and no old byte is behind it. */
function isShort(s: Scene, what: string, to: number): void {
  const { f, h } = s
  f.equal(`${what}: length`, s.size, to)
  f.equal(
    `${what}: what the thread keeps`,
    keptBy(h.world.kernel, h.task.slot).owner,
    Owner.Nothing,
  )
  f.equal(`${what}: grow`, s.resize(to + BOTH), 0)
  s.shows(`${what}: the old bytes`, 0, to, OLD)
  s.shows(`${what}: the rest`, to, to + BOTH, 0)
}

/** The handler puts each kind of file behind the descriptor, after each step. */
export function otherBehindDescriptor(f: Findings): void {
  for (const [name, change] of Object.entries(changes))
    for (const kind of Object.keys(others)) {
      let at = 1
      while (putsAfter(f, name, change, kind, at)) at++
      f.isTrue(`${name}, ${kind}: it took steps`, at > 3)
    }
}
function putsAfter(f: Findings, name: string, change: Change, kind: string, at: number): boolean {
  const { from, to, act, answer, room } = change
  const s = new Scene(f, { bytes: from, world: makeWorld(false, room) })
  leaveBehindEnd(s, from)
  const { h, host, fd } = s
  const other = others[kind]!(s, from)
  const mine = open(h, PATH, Open.CREAT)
  const { left } = s
  let before: string | undefined
  let size = from
  host.between = (steps) => {
    if (steps !== at) return
    ;({ size } = s)
    f.equal("let go", host.calls.let_go(host.caller), 0)
    f.equal("the other one", dupTo(h, other.fd, fd, DupFlag.EXACT), fd)
    before = other.look()
  }
  const got = act(s)
  host.between = undefined
  const what = `${name}, ${kind} after step ${at}`
  if (before === undefined) {
    f.equal(what, got, answer)
  } else {
    f.equal(what, got, size === to ? 0 : -Errno.BADF)
    f.equal(`${what}: the other one`, other.look(), before)
    f.equal("let go again", host.calls.let_go(host.caller), 0)
    f.equal("the first one", dupTo(h, mine, fd, DupFlag.EXACT), fd)
    if (size === from) f.equal(`${what}: pages that files can have`, s.left, left)
    if (size < from || from > BOTH) isShort(s, what, size)
    else isDropped(s, what, from, left, h.task.slot)
  }
  f.equal("close", close(h, mine), 0)
  other.close()
  s.finish()
  return before !== undefined
}

/** What another thread does with the descriptor. The answer is the one of its call. */
const byThread: Readonly<Record<string, (s: Scene, other: Other) => number>> = {
  "closes it": ({ h, fd }) => close(h, fd),
  "puts another file there": ({ h, fd }, other) => dupTo(h, other.fd, fd, DupFlag.EXACT) - fd,
}
/** The call goes on in the open file that its own thread keeps, before and after the new length is there. */
export function anotherThread(f: Findings): void {
  for (const [name, change] of Object.entries(changes))
    for (const act of Object.keys(byThread)) {
      let at = 1
      while (leadsElsewhere(f, name, change, act, at)) at++
      f.isTrue(`${name}, another thread ${act}: it took steps`, at > 3)
    }
}
function leadsElsewhere(
  f: Findings,
  name: string,
  change: Change,
  act: string,
  at: number,
): boolean {
  const { from, to, answer, room } = change
  const s = new Scene(f, { bytes: from, world: makeWorld(false, room) })
  leaveBehindEnd(s, from)
  const { h, host, fd } = s
  const other = others[SAME]!(s, from)
  const mine = open(h, PATH, Open.CREAT)
  const second: Task = secondThread(h)
  let before: string | undefined
  const what = `${name}, another thread ${act} after step ${at}`
  host.between = (steps) => {
    if (steps !== at) return
    as(h, second, () => f.equal(what, byThread[act]!(s, other), 0))
    before = other.look()
  }
  f.equal(what, change.act(s), answer)
  host.between = undefined
  f.equal("let go", host.calls.let_go(host.caller), 0)
  if (before !== undefined) {
    f.equal(`${what}: the other one`, other.look(), before)
    f.equal("the first one", dupTo(h, mine, fd, DupFlag.EXACT), fd)
  }
  f.equal(`${what}: length`, s.size, to)
  const kept = Math.min(from, to)
  s.shows(`${what}: the old bytes`, 0, kept, OLD)
  // The last byte can be the one that was written.
  s.shows(`${what}: the rest`, kept, Math.max(kept, to - 1), 0)
  f.equal(`${what}: grow`, s.resize(to + PART), 0)
  s.shows(`${what}: behind that`, to, to + PART, 0)
  endProcess(h.world.kernel, second.slot, THREAD_OVER)
  f.equal("close", close(h, mine), 0)
  other.close()
  s.finish()
  return before !== undefined
}

/** The handler closes and removes the file, and a new one gets its row and its descriptor. */
export function otherInSameRow(f: Findings): void {
  for (const [name, change] of Object.entries(changes)) {
    let at = 1
    while (replacesAfter(f, name, change, at)) at++
    f.isTrue(`${name}: it took steps`, at > 3)
  }
}
function replacesAfter(f: Findings, name: string, change: Change, at: number): boolean {
  const { from, to, act, answer, room } = change
  const s = new Scene(f, { bytes: from, world: makeWorld(false, room) })
  const { h, host, fd } = s
  const row = rowOf(s, PATH)
  const what = `${name}, a new file after step ${at}`
  let before: string | undefined
  let isPublished = false
  host.between = (steps) => {
    if (steps !== at) return
    isPublished = s.size === to
    f.equal("let go", host.calls.let_go(host.caller), 0)
    s.mapped.unmap()
    s.homes.length = 0
    f.equal("close and remove", close(h, fd) || unlink(h, PATH), 0)
    f.equal("the new file", open(h, PATH, Open.CREAT), fd)
    f.equal("the row of the new file", rowOf(s, PATH), row)
    host.writeAll(fd, 0, filled(from, NEW))
    before = wordsOf(s, row)
  }
  const got = act(s)
  host.between = undefined
  if (before === undefined) {
    f.equal(what, got, answer)
  } else {
    f.equal(what, got, isPublished ? 0 : -Errno.BADF)
    f.equal(`${what}: that one`, wordsOf(s, row), before)
    s.shows(what, 0, from, NEW)
  }
  s.finish()
  return before !== undefined
}

/** A `truncate` by a path in the handler ends the hold on the first file, or puts another one there. */
interface Handler {
  readonly name: string
  readonly act: (s: Scene) => void
  /** What the thread keeps after that. */
  readonly owner: string
}
const handlers: readonly Handler[] = [
  {
    name: "a handler that cuts another file",
    act: (s) => s.f.equal("the plain file", makesPlain(s), 0),
    owner: Owner.Nothing,
  },
  { name: "a handler that jumps out of a long cut", act: jumpsOut, owner: Owner.ToCut },
]
const APPENDED = 100
export function otherByPath(f: Findings): void {
  for (const handler of handlers)
    for (const [from, to] of [
      [BOTH, 0],
      [MANY * PAGE, 0],
      [PIECE, BOTH],
    ] as const) {
      let at = 1
      while (cutsAfter(f, handler, from, to, at)) at++
      f.isTrue(`${handler.name}: it took steps`, at > 3)
    }
}
function cutsAfter(
  f: Findings,
  { name, act, owner }: Handler,
  from: number,
  to: number,
  at: number,
): boolean {
  const s = new Scene(f, { bytes: from, world: makeWorld(false, MANY_PAGES) })
  leaveBehindEnd(s, from)
  makeLong(s)
  const { h, host } = s
  const { slot } = h.task
  const peer = s.peer()
  const what = `from ${from} to ${to} by its path, ${name} after step ${at}`
  let [came, isPublished, size] = [false, false, from]
  let long = h.look(LONG).size
  host.between = (steps) => {
    if (steps !== at) return
    came = true
    ;({ size } = s)
    isPublished = size === to
    f.equal("let go", host.calls.let_go(host.caller), 0)
    act(s)
    long = h.look(LONG).size
    if (!isPublished) return
    f.equal("append", peer.write(s.fd, to, filled(APPENDED, NEW)), APPENDED)
  }
  const got = byPath(s, host, slot, to)
  host.between = undefined
  f.equal(what, got, came && !isPublished ? -Errno.BADF : 0)
  f.equal(`${what}: the long file`, h.look(LONG).size, long)
  const kept = keptBy(h.world.kernel, slot)
  f.equal(`${what}: what the thread keeps`, kept.owner, came ? owner : Owner.Nothing)
  // Lets go of a file that the handler has left there, as the first step of every such call does.
  f.equal("the plain file", makesPlain(s), 0)
  if (got < 0) {
    f.equal(`${what}: length before the call begins anew`, s.size, size)
    f.equal(`${what}, anew`, byPath(s, host, slot, to), 0)
  }
  const end = isPublished ? to + APPENDED : to
  f.equal(`${what}: length`, s.size, end)
  s.shows(`${what}: the old bytes`, 0, Math.min(from, to), OLD)
  if (isPublished) s.shows(`${what}: what a peer has appended`, to, end, NEW)
  f.equal(`${what}: grow`, s.resize(BOTH + PART), 0)
  s.shows(`${what}: the rest`, isPublished ? end : Math.min(from, to), BOTH + PART, 0)
  s.finish()
  return came
}

const again: Readonly<Record<string, (s: Scene) => void>> = {
  "a shorter growth": (s) => s.f.equal("grow", s.resize(PART), 0),
  "a write behind a gap": ({ f, host, fd }) =>
    f.equal("write", host.write(fd, PART - 1, filled(1, 0)), 1),
}
/** The page stops without a word when somebody has the lock. Its next call is about the same file, and needs fewer pages. */
export function sameFileAgain(f: Findings): void {
  for (const [name, act] of Object.entries(again)) {
    const s = new Scene(f, { bytes: PIECE, world: makeWorld(false, MANY_PAGES) })
    leaveBehindEnd(s, PIECE)
    const { left, host } = s
    // More than one change can free.
    reserveBehind(s, 2 * STEP_PAGES)
    f.isTrue(`${name}: the first call stops`, stopsAfter(3, s, callerOf(s), byDescriptor))
    act(s)
    f.equal("let go", host.calls.let_go(host.caller), 0)
    const map = 1
    f.equal(`${name}: charged`, left - s.left, PAGES_OF_PART - PIECE / PAGE + map)
    f.equal(`${name}: length`, s.size, PART)
    s.shows(`${name}: the old bytes`, 0, PIECE, OLD)
    s.shows(`${name}: the rest`, PIECE, PART, 0)
    s.finish()
  }
}
