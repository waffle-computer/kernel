/** A shrink that takes more than one edit. Each one leaves a file that is whole, only shorter than before, and nothing old behind its end. */
import { strict as assert } from "node:assert"
import type { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../../kernel/abi/wire.ts"
import { Errno, THREAD_OVER } from "../../../../kernel/tables/layout.ts"
import {
  DIRECT_PAGES,
  InodeField,
  PAGE,
  PAGE_WORDS,
  STEP_LOOKS,
  STEP_PAGES,
} from "../../../../kernel/tables/store.ts"
import { endProcess } from "../../processes.ts"
import { makeWorld } from "../../world.ts"
import { Volume } from "../disk-volume.ts"
import { type Findings, fileRow } from "../findings.ts"
import { allocate, close, open, parking, resize, truncate, unlink } from "../programs.ts"
import { thread } from "../relatives.ts"
import { contentsOf, reopened } from "../reopened.ts"
import { Host, Lost, PART, PIECE } from "./host.ts"
import { namesVersion } from "./page-version.ts"
import { filled, MANY_PAGES, NEW, OLD, PATH, reserveBehind, Scene } from "./scene.ts"

const BOTH = 2 * PART
const ONE = filled(1, NEW)
/** As many as the page has that opens the volume again. */
const ROWS = 1024
const MANY = 2 * STEP_PAGES + 88

export type Regrow = (s: Scene, host: Host) => void
type Regrowths = Readonly<Record<string, Regrow>>

/** More pages than two edits can free, with the first ones mapped. */
function withPages(f: Findings): Scene {
  return new Scene(f, { bytes: MANY * PAGE, world: makeWorld(false, MANY_PAGES) })
}
/** Few pages, and more places than two edits can look at. */
export function withPlaces(f: Findings, volume?: Volume): Scene {
  const s = new Scene(f, { bytes: BOTH, world: volume?.h.world })
  if (volume) s.host.serve = () => volume.disk.serveLoads()
  for (let at = PAGE_WORDS; at <= 2 * STEP_LOOKS + PAGE_WORDS; at += PAGE_WORDS)
    f.equal("a byte far behind", s.host.write(s.fd, at * PAGE, ONE), 1)
  if (volume) f.equal("save", volume.disk.commit(), 0)
  return s
}
interface Made {
  readonly s: Scene
  readonly volume?: Volume
}
const kinds: Readonly<Record<string, (f: Findings) => Made>> = {
  "many pages": (f) => ({ s: withPages(f) }),
  "many places": (f) => ({ s: withPlaces(f) }),
  "many places, saved": (f) => {
    const volume = new Volume(ROWS)
    return { s: withPlaces(f, volume), volume }
  },
}
const sizes = [0, 1, PIECE + 7, PART + PIECE] as const

export function onlyShorter(f: Findings): void {
  for (const [kind, make] of Object.entries(kinds))
    for (const to of sizes) {
      const { s, volume } = make(f)
      const what = `${kind}, to ${to}`
      const lengths = [s.size]
      s.host.between = () => lengths.push(s.size)
      f.equal(what, s.resize(to), 0)
      f.isTrue(
        `${what}: longer again: ${lengths}`,
        lengths.every((size, i) => i === 0 || size <= lengths[i - 1]!),
      )
      f.isTrue(`${what}: several edits`, new Set(lengths).size > 2)
      f.equal(`${what}: length`, s.size, to)
      s.shows(`${what}: what is left`, 0, to, OLD)
      f.equal(`${what}: grow`, s.resize(BOTH), 0)
      s.shows(`${what}: behind that`, to, BOTH, 0)
      f.equal(`${what}: none`, s.resize(0), 0)
      if (volume) f.equal("save", volume.disk.commit(), 0)
      s.finish()
    }
}

/** The Worker is gone after step `at` of a long cut. Then somebody else makes the file longer. */
function regrowsAfter(
  f: Findings,
  make: (f: Findings) => Made,
  what: string,
  to: number,
  regrow: Regrow,
  at: number,
): boolean {
  const { s, volume } = make(f)
  const before = s.size
  const peer = s.peer()
  if (volume) peer.serve = () => volume.disk.serveLoads()
  s.host.between = (steps) => {
    if (steps === at) throw new Lost()
  }
  let isLost = false
  try {
    f.equal(what, s.resize(to), 0)
  } catch (error) {
    if (!(error instanceof Lost)) throw error
    isLost = true
  }
  const { size } = s
  f.isTrue(`${what}: length ${size}`, size >= to && size <= before)
  s.shows(`${what}: what is left`, 0, Math.min(size, BOTH), OLD)
  if (volume) opensAgain(f, what, volume, size)
  regrow(s, peer)
  f.isTrue(`${what}: longer`, s.size > size)
  s.shows(`${what}: behind that`, size, Math.min(s.size, size + BOTH), 0)
  f.equal(`${what}: the peer cuts`, peer.resize(s.fd, to), 0)
  f.equal(`${what}: grow`, peer.resize(s.fd, BOTH), 0)
  s.shows(`${what}: behind the short end`, to, BOTH, 0)
  s.finish()
  return isLost
}
/** A program that waits for the disk in the meantime gets what this one brings. */
function withDisk(disk: { readonly serveLoads: () => void }, work: () => void): void {
  const before = parking.park
  parking.park = () => disk.serveLoads()
  try {
    work()
  } finally {
    parking.park = before
  }
}
/** The computer stops now, and a page opens the volume after that. */
function opensAgain(f: Findings, what: string, { disk, file }: Volume, size: number): void {
  f.equal(`${what}: save`, disk.commit(), 0)
  const { h, disk: later } = reopened(file.crashed(() => false))
  withDisk(later, () => isWholeThere(f, what, h, size))
}
function isWholeThere(f: Findings, what: string, h: Hand, size: number): void {
  const fd = open(h, PATH, Open.CREAT)
  f.equal(`${what}: length on disk`, h.look(PATH).size, size)
  const kept = Math.min(size, PIECE)
  f.equal(`${what}: cut there`, resize(h, fd, kept), 0)
  f.equal(`${what}: grow there`, resize(h, fd, BOTH), 0)
  const bytes = contentsOf(h, PATH)
  const wrong = bytes.findIndex((byte, i) => byte !== (i < kept ? OLD : 0))
  f.equal(`${what}: a wrong byte there`, wrong, -1)
}
export function stopsThenGrows(f: Findings, regrowths: Regrowths): void {
  for (const [kind, make] of Object.entries(kinds))
    for (const [name, regrow] of Object.entries(regrowths))
      for (const to of [1, PART + PIECE])
        everyRegrowth(f, make, `${kind}, to ${to}, ${name}`, to, regrow)
}
function everyRegrowth(
  f: Findings,
  make: (f: Findings) => Made,
  name: string,
  to: number,
  regrow: Regrow,
): void {
  let at = 1
  while (regrowsAfter(f, make, `${name} after step ${at}`, to, regrow, at)) at++
  f.isTrue(`${name}: it took steps`, at > 2)
}
/** Each way to make the file longer than it is. */
export const longer: Regrowths = {
  ftruncate: (s, host) => s.f.equal("a longer file", host.resize(s.fd, s.size + BOTH), 0),
  "a far pwrite": (s, host) => {
    const end = s.size + BOTH
    s.f.equal("a zero far behind", host.write(s.fd, end - 1, filled(1, 0)), 1)
  },
  "an append": (s, host) => {
    s.f.isTrue("append", host.write(s.fd, s.size, filled(PAGE, 0)) > 0)
  },
  // Of a mapped file it needs a hook that isn't here yet.
  "fallocate, once it is not mapped": (s) => {
    s.mapped.unmap()
    s.homes.length = 0
    const { serve } = s.host
    const grow = (): void => s.f.equal("allocate", allocate(s.h, s.fd, s.size, BOTH), 0)
    if (serve) return withDisk({ serveLoads: serve }, grow)
    grow()
  },
}

/** Somebody else changes the file after step `at` of a long cut. That only takes more away, and what comes after its last edit stays. */
export function besidePeer(f: Findings): void {
  const to = PIECE + 7
  const others = [0, PIECE, PART + 9, 3 * STEP_LOOKS * PAGE]
  for (const [kind, make] of Object.entries(kinds))
    for (const other of others) {
      let at = 1
      while (changesAfter(f, make, `${kind}, ${other} after step ${at}`, to, other, at)) at++
    }
}
function changesAfter(
  f: Findings,
  make: (f: Findings) => Made,
  what: string,
  to: number,
  other: number,
  at: number,
): boolean {
  const { s, volume } = make(f)
  const peer = s.peer()
  if (volume) peer.serve = () => volume.disk.serveLoads()
  const before = s.size
  let came = false
  let expected: number = to
  s.host.between = (steps) => {
    if (steps !== at) return
    came = true
    const { size } = s
    // After the last edit the peer comes later. Before that a shorter file has nothing left to take, once the cut has begun.
    if (size === to || (size < before && other < to)) expected = other
    f.equal(`${what}: the peer`, peer.resize(s.fd, other), 0)
  }
  f.equal(what, s.resize(to), 0)
  s.host.between = undefined
  const { size } = s
  f.equal(`${what}: length`, size, expected)
  const kept = came ? Math.min(to, other) : to
  s.shows(`${what}: what is left`, 0, Math.min(kept, size), OLD)
  f.equal(`${what}: grow`, s.resize(size + BOTH), 0)
  s.shows(`${what}: behind that`, kept, BOTH, 0)
  s.finish()
  return came
}

/** Only pages that a stopped allocation has left are behind the end. The cut to the same length frees them, and changes no length. */
export function onlyReserved(f: Findings): void {
  for (const parts of [[0, PART], []]) {
    const s = new Scene(f, { bytes: PIECE, parts, world: makeWorld(false, MANY_PAGES) })
    const { left } = s
    reserveBehind(s, 2 * STEP_PAGES)
    const lengths = new Set<number>()
    s.host.between = () => lengths.add(s.size)
    f.equal("the same length", s.resize(PIECE), 0)
    s.host.between = undefined
    f.isTrue("it took steps", s.host.steps > 1)
    f.equal("lengths", Array.from(lengths).join(), String(PIECE))
    f.equal("pages that files can have", s.left, left)
    s.finish()
  }
}
/** The page has named a version. As long as nothing is cut, somebody else's bytes count. After that, the call goes on to its end. */
export function pageCutsLong(f: Findings): void {
  for (const hasLong of [false, true]) {
    let at = 1
    while (appendsToLong(f, hasLong, at)) at++
    f.isTrue("it took steps", at > 3)
  }
}
function appendsToLong(f: Findings, hasLong: boolean, at: number): boolean {
  const s = hasLong
    ? withPages(f)
    : new Scene(f, { bytes: BOTH, world: makeWorld(false, MANY_PAGES) })
  if (!hasLong) reserveBehind(s, 2 * STEP_PAGES)
  const page = s.mapped.onPage()
  const old = s.size
  const to = PIECE
  namesVersion(s, page)
  let came = false
  let [errno, size] = [0, to]
  page.between = (steps) => {
    if (steps !== at) return
    came = true
    const end = s.size
    const isDone = end === to
    if (end === old && !isDone) errno = -Errno.AGAIN
    // What comes in the middle of a cut that has begun goes with it.
    if (end === old || isDone) size = end + 1
    f.equal("the append", s.host.write(s.fd, end, ONE), 1)
  }
  const what = `${hasLong ? "many pages" : "only reserved ones"}, an append after step ${at}`
  f.equal(what, page.resize(s.fd, to), errno)
  page.between = undefined
  f.equal(`${what}: length`, s.size, size)
  s.finish()
  return came
}

/** What a finished cut of a file that nobody has mapped does with pages in the row itself, when the map is only on disk. */
export function ordinaryDirect(f: Findings): void {
  const from = InodeField.DIRECT
  const ways: Readonly<Record<string, (s: Scene) => number>> = {
    "the same length": (s) => resize(s.h, s.fd, 100),
    "a shorter file": (s) => resize(s.h, s.fd, 50),
    "a shorter file by its path": (s) => truncate(s.h, PATH, 50),
    "an empty file": (s) => resize(s.h, s.fd, 0),
    "open and empty": ({ h }) => close(h, open(h, PATH, Open.TRUNC)),
  }
  for (const [name, cut] of Object.entries(ways)) {
    const { s, volume, row, end } = withDirect(f)
    const { store } = s.h.world
    withDisk(volume.disk, () => f.equal(name, cut(s), 0))
    const first = s.size > 0 ? 1 : 0
    const behind = store.slice(row + from + first, row + from + DIRECT_PAGES)
    f.equal(`${name}: pages behind the end`, behind.join(), behind.fill(0).join())
    withDisk(volume.disk, end)
    f.equal("save", volume.disk.commit(), 0)
    s.finish()
  }
  const { s, volume, end } = withDirect(f)
  withDisk(volume.disk, () => {
    f.equal("unlink", unlink(s.h, PATH), 0)
    f.equal("the last release", close(s.h, s.fd), 0)
    end()
  })
  f.equal("save", volume.disk.commit(), 0)
  f.isWhole(s.h)
}
/** Another thread makes the file longer while it is mapped, and stops as soon as the new pages are there. Answers how it ends. */
function growsWithoutEnd(s: Scene, { disk }: Volume, isThere: () => boolean): () => void {
  const { f, h, fd, mapped, homes } = s
  const slot = thread(h, h.task, true)
  const host = new Host(s.host.core, slot, mapped.homes)
  host.serve = () => disk.serveLoads()
  host.between = () => {
    if (isThere()) throw new Lost()
  }
  assert.throws(() => host.resize(fd, DIRECT_PAGES * PAGE), Lost)
  f.isTrue("pages are behind the end", isThere())
  mapped.unmap()
  homes.length = 0
  return () => endProcess(h.world.kernel, slot, THREAD_OVER)
}
function withDirect(f: Findings): { s: Scene; volume: Volume; row: number; end: () => void } {
  const volume = new Volume()
  const s = new Scene(f, { bytes: 100, parts: [0], world: volume.h.world })
  const { store, at } = s.h.world
  const row = at.inode + fileRow(s.h, PATH) * InodeField.WORDS
  reserveBehind(s, 60)
  f.equal("save", volume.disk.commit(), 0)
  for (let time = 0; time < 3; time++) volume.core.letPagesGo(0, at.pages, at.pages)
  f.isTrue("the map is only on disk", store[row + InodeField.INDIRECT]! < 0)
  const end = growsWithoutEnd(s, volume, () => store[row + InodeField.DIRECT + 1] !== 0)
  f.equal("length", s.size, 100)
  f.isTrue("the map is still on disk", store[row + InodeField.INDIRECT]! < 0)
  return { s, volume, row, end }
}
