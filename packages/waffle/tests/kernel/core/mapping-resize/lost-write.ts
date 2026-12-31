/** A write into a mapped part whose Worker is gone between the new length and the bytes. A write that begins at the end or before it may
 * show what the same file had behind that, for one stage at most. A write behind a gap shows nothing old. Nobody ever sees bytes of
 * another file, which the last page of a file can have behind the end. */
import { AREA } from "../../../../kernel/core/area.ts"
import { answerOf } from "../../../../kernel/core/reply.ts"
import { Answer, Step } from "../../../../kernel/core/shared-numbers.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { Open, Whence } from "../../../../kernel/abi/wire.ts"
import type { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { InodeField, PAGE, PAGE_WORDS, PageField } from "../../../../kernel/tables/store.ts"
import { CheckedCore } from "../checked.ts"
import { pagesOf, Volume } from "../disk-volume.ts"
import type { Findings } from "../findings.ts"
import { close, open, parking } from "../programs.ts"
import { contentsOf, reopened } from "../reopened.ts"
import { Host, Lost, Need, PART, PIECE } from "./host.ts"
import { filled, leaveBehindEnd, NEW, OLD, PATH, Scene, STALE } from "./scene.ts"
import { Before, release } from "./stops.ts"

/** Another file has these. They must never be seen here. */
const FOREIGN = 0x99
const FOREIGN_PAGES = 96
const AT_POSITION = -1
const STAGE = AREA.STAGE_BYTES
/** On a page that has bytes before it, and so its rest is behind the end. */
const END = PIECE + 100
const NEAR_BORDER = PART - 3000
const LONG = 5 * PAGE

/** The Worker is gone when it holds a part for the `at`th time and has to change its home. `look` still sees it alive. */
export function losesWorker(s: Scene, act: () => void, at = 1, look?: () => void): void {
  const { f, host } = s
  let isLost = false
  let left = at
  host.beforeTransfer = () => {
    if (--left > 0) return
    look?.()
    throw new Lost()
  }
  try {
    act()
  } catch (error) {
    if (!(error instanceof Lost)) throw error
    isLost = true
  }
  f.isTrue("the Worker is gone before the transfer", isLost)
  host.beforeTransfer = undefined
  release(s, host.core.worker)
}

/** Pages with the bytes of another file are free, and the next file gets them. */
export function leaveForeign(h: Hand): void {
  const calls = Host.of(h.world, new Map())
  const fd = open(h, "/open/foreign", Open.CREAT)
  if (fd < 0) throw new Error(`open: ${fd}`)
  calls.writeAll(fd, 0, filled(FOREIGN_PAGES * PAGE, FOREIGN))
  if (calls.resize(fd, 0) !== 0) throw new Error("the other file keeps its pages")
  close(h, fd)
}

interface Way {
  /** How long the file is before. */
  readonly end: number
  readonly parts?: readonly number[]
  /** The Worker is lost at this transfer. */
  readonly at?: number
  /** Where the write begins, if that is before the end. */
  readonly start?: number
  /** Where the range begins that the lost step has shown. */
  readonly from?: number
  /** So much longer it is at least before a shrink that reaches its part. */
  readonly more?: number
  readonly act: (s: Scene, host: Host) => void
}
function appending({ h }: Scene): number {
  const fd = h.open(PATH, { write: true, appends: true })
  if (fd < 0) throw new Error(`open to append: ${fd}`)
  return fd
}
function atEnd(s: Scene): number {
  if (s.size <= 0) throw new Error("the position is not at the end")
  return s.fd
}
const bytes = (count: number): Uint8Array => filled(count, NEW)
const appends: Readonly<Record<string, Way>> = {
  "a pwrite": { end: END, act: (s, host) => host.write(s.fd, END, bytes(STAGE)) },
  "a short pwrite": { end: END, act: (s, host) => host.write(s.fd, END, bytes(7)) },
  "a pwrite on a new page": { end: PIECE, act: (s, host) => host.write(s.fd, PIECE, bytes(STAGE)) },
  "a write": { end: END, act: (s, host) => host.write(atEnd(s), AT_POSITION, bytes(STAGE)) },
  "an append": { end: END, act: (s, host) => host.write(appending(s), AT_POSITION, bytes(STAGE)) },
  "a long pwrite": { end: END, act: (s, host) => host.writeLong(s.fd, END, bytes(LONG)) },
  "a long write": {
    end: END,
    act: (s, host) => host.writeLong(atEnd(s), AT_POSITION, bytes(LONG)),
  },
  "a long append": {
    end: END,
    act: (s, host) => host.writeLong(appending(s), AT_POSITION, bytes(LONG)),
  },
  "a long append up to the second part": {
    end: NEAR_BORDER,
    parts: [0, PART],
    act: (s, host) => host.writeLong(appending(s), AT_POSITION, bytes(LONG)),
  },
  "an append up to the second part": {
    end: NEAR_BORDER,
    parts: [0, PART],
    act: (s, host) => host.writeAll(s.fd, NEAR_BORDER, bytes(STAGE)),
  },
  "an append in the second part": {
    end: NEAR_BORDER,
    parts: [0, PART],
    at: 2,
    from: PART,
    act: (s, host) => host.writeAll(s.fd, NEAR_BORDER, bytes(STAGE)),
  },
}
function positioned(s: Scene, host: Host, start: number): number {
  const reply = host.calls.seek(host.caller, s.fd, BigInt(start), Whence.SET)
  if (Number(reply) !== start) throw new Error(`seek: ${reply}`)
  return s.fd
}
/** With `O_APPEND` a write never begins before the end. */
const overEnd: Readonly<Record<string, Way>> = {
  "a pwrite": {
    end: END,
    start: END - 10,
    act: (s, host) => host.write(s.fd, END - 10, bytes(STAGE)),
  },
  "a short pwrite": {
    end: END,
    start: END - 3,
    act: (s, host) => host.write(s.fd, END - 3, bytes(7)),
  },
  "a pwrite from the page before": {
    end: END,
    start: PIECE - 10,
    act: (s, host) => host.write(s.fd, PIECE - 10, bytes(STAGE)),
  },
  "a pwrite to a new page": {
    end: PIECE,
    start: PIECE - 10,
    act: (s, host) => host.write(s.fd, PIECE - 10, bytes(STAGE)),
  },
  "a write": {
    end: END,
    start: END - 10,
    act: (s, host) => host.write(positioned(s, host, END - 10), AT_POSITION, bytes(STAGE)),
  },
  "a long pwrite": {
    end: END,
    start: END - 10,
    act: (s, host) => host.writeLong(s.fd, END - 10, bytes(LONG)),
  },
  "a long write": {
    end: END,
    start: END - 10,
    act: (s, host) => host.writeLong(positioned(s, host, END - 10), AT_POSITION, bytes(LONG)),
  },
  "a long pwrite up to the second part": {
    end: NEAR_BORDER,
    start: NEAR_BORDER - 10,
    parts: [0, PART],
    act: (s, host) => host.writeLong(s.fd, NEAR_BORDER - 10, bytes(LONG)),
  },
  "a pwrite up to the second part": {
    end: NEAR_BORDER,
    start: NEAR_BORDER - 10,
    parts: [0, PART],
    act: (s, host) => host.writeAll(s.fd, NEAR_BORDER - 10, bytes(STAGE)),
  },
  "a pwrite over the end in the second part": {
    end: PART + 100,
    start: PART - 10,
    parts: [0, PART],
    at: 2,
    act: (s, host) => host.writeAll(s.fd, PART - 10, bytes(STAGE)),
  },
  "a long pwrite over the end in the second part": {
    end: PART + 100,
    start: PART + 10,
    parts: [0, PART],
    act: (s, host) => host.writeLong(s.fd, PART + 10, bytes(LONG)),
  },
}
const behindGap: Readonly<Record<string, Way>> = {
  "a pwrite in the page": {
    end: END,
    at: 2,
    act: (s, host) => host.write(s.fd, END + 50, bytes(STAGE)),
  },
  "a short pwrite in the page": {
    end: END,
    at: 2,
    act: (s, host) => host.write(s.fd, END + 50, bytes(7)),
  },
  "a pwrite behind a page": {
    end: END,
    at: 2,
    act: (s, host) => host.write(s.fd, END + PAGE, bytes(STAGE)),
  },
  "a long pwrite behind a page": {
    end: END,
    at: 2,
    act: (s, host) => host.writeLong(s.fd, END + PAGE, bytes(LONG)),
  },
  // No part is in the gap.
  "a pwrite where the only part begins": {
    end: END,
    parts: [PART],
    at: 2,
    from: PART,
    more: PART,
    act: (s, host) => host.write(s.fd, PART, bytes(STAGE)),
  },
}

interface Left {
  readonly value: number
  readonly more: number
  readonly act: (s: Scene, end: number) => void
}
const leftBehind: Readonly<Record<string, Left>> = {
  "a program has stored behind the end": { value: STALE, more: 0, act: leaveBehindEnd },
  "a shrink has lost its Worker": {
    value: OLD,
    more: 2 * PIECE,
    act: (s, end) => losesWorker(s, () => s.resize(end)),
  },
}

/** How often each value is there. */
function counted(range: Uint8Array): string {
  const counts = new Map<number, number>()
  for (const byte of range) counts.set(byte, (counts.get(byte) ?? 0) + 1)
  return Array.from(counts, ([value, count]) => `${count} of 0x${value.toString(16)}`).join(", ")
}

/** While the writer lives it holds the part. The length is new already, but nobody can read the range. */
function looksAlive(s: Scene, peer: Host, from: number): void {
  const { f, fd, host, homes } = s
  f.isTrue("the length is new already", s.size > from)
  const reply = peer.calls.read_at(peer.caller, fd, from, 1, Step.WHOLE)
  f.equal("a reader has to wait", answerOf(reply), Answer.NEEDS)
  f.equal("for the part", peer.tag, Need.Mapping)
  const { part } = homes.find((home) => from >= home.from && from < home.from + PART)!
  const taken = peer.mappings.call("mapping_busy", peer.caller, part, Busy.Take)
  f.equal("which the writer has", taken, host.core.worker + 1)
}

/** Where the pages of the file are when the write comes. */
const Kept = { MEMORY: "in memory", SAVED: "saved", COLD: "only on disk" } as const
type Kept = (typeof Kept)[keyof typeof Kept]

/** A file of `end` bytes and more, in pages that another file has had. */
function sceneOf(
  f: Findings,
  { end, parts = [0], more = 0 }: Way,
  left: Left,
  kept: Kept,
): { s: Scene; volume?: Volume } {
  const volume = kept === Kept.MEMORY ? undefined : new Volume()
  const s = new Scene(f, {
    bytes: end + (left.more && Math.max(left.more, more)),
    parts,
    world: volume?.h.world,
    before: leaveForeign,
  })
  left.act(s, end)
  f.equal("length before", s.size, end)
  if (!volume) return { s }
  f.equal("save", volume.disk.commit(), 0)
  if (kept === Kept.COLD) {
    const { pages } = volume.at
    for (let time = 0; time < 3; time++) volume.core.letPagesGo(0, pages, pages)
    f.equal("pages in memory", pagesOf(volume, PATH).length, 0)
  }
  return { s, volume }
}

interface Seen {
  readonly shown: Uint8Array
  readonly unmapped: Uint8Array
}
/** What a reader sees in the new range: while the part is mapped, and when only the pages of the file are left. */
function lost(f: Findings, what: string, way: Way, left: Left, kept: Kept): Seen {
  const { end, start = end, at, from = end } = way
  const { s, volume } = sceneOf(f, way, left, kept)
  const { host, fd } = s
  const peer = s.peer()
  host.serve = peer.serve = () => volume?.disk.serveLoads()
  losesWorker(
    s,
    () => way.act(s, host),
    at,
    () => looksAlive(s, peer, from),
  )
  const { size } = s
  f.isTrue(`${what}: longer`, size > from)
  s.shows(`${what}: the bytes before`, 0, start, OLD)
  const shown = peer.read(fd, from, size - from)
  s.mapped.unmap()
  s.homes.length = 0
  const unmapped = peer.read(fd, from, size - from)
  console.log(`   ${what}: ${counted(shown)}. Unmapped: ${counted(unmapped)}`)
  s.finish()
  return { shown, unmapped }
}
function eachLoss(
  f: Findings,
  ways: Readonly<Record<string, Way>>,
  look: (what: string, seen: Seen, value: number) => void,
): void {
  for (const kept of Object.values(Kept))
    for (const [before, left] of Object.entries(leftBehind))
      for (const [name, way] of Object.entries(ways)) {
        const what = `${name}, ${before}, ${kept}`
        look(what, lost(f, what, way, left, kept), left.value)
      }
}
/** One stage at most, and all of it the file's own. */
function showsOwn(f: Findings, ways: Readonly<Record<string, Way>>): void {
  eachLoss(f, ways, (what, { shown, unmapped }, value) => {
    f.isTrue(`${what}: ${shown.length} bytes`, shown.length <= STAGE)
    const isOwn = (byte: number): boolean => byte === 0 || byte === OLD || byte === value
    f.isTrue(
      `${what}: shows ${counted(shown)}`,
      shown.every((byte) => byte === value),
    )
    f.isTrue(`${what}: the pages have ${counted(unmapped)}`, unmapped.every(isOwn))
  })
}
export const lostAppends = (f: Findings): void => showsOwn(f, appends)
export const lostOverEnd = (f: Findings): void => showsOwn(f, overEnd)
export function lostBehindGap(f: Findings): void {
  eachLoss(f, behindGap, (what, { shown, unmapped }) => {
    f.isTrue(
      `${what}: shows ${counted(shown)}`,
      shown.every((byte) => byte === 0),
    )
    f.isTrue(
      `${what}: the pages have ${counted(unmapped)}`,
      unmapped.every((byte) => byte === 0),
    )
  })
}

/** What the page with the end has behind that, and whether the disk has to save it. */
function lastPage(
  { h }: Scene,
  end: number,
): { readonly rest: Uint8Array; readonly state: number } {
  const { store, at } = h.world
  const index = Math.floor(end / PAGE)
  const row = at.inode + h.world.rowOf(PATH) * InodeField.WORDS
  const page = store[row + InodeField.DIRECT + index]!
  if (page <= 0) throw new Error(`page ${index} is not in memory`)
  const from = at.page + page * PAGE_WORDS
  const bytes = new Uint8Array(store.slice(from, from + PAGE_WORDS).buffer)
  return {
    rest: bytes.subarray(end - index * PAGE),
    state: store[at.pageTable + page * PageField.WORDS + PageField.STATE]!,
  }
}
const everyStep = {
  "a short append": appends["a short pwrite"]!,
  "an append": appends["an append"]!,
  "a write over the end": overEnd["a pwrite"]!,
}
/** The new length and the clear page come together, or neither of them. */
export function everyStopOfWrite(f: Findings): void {
  const left = leftBehind["a program has stored behind the end"]!
  for (const [name, way] of Object.entries(everyStep))
    for (const kept of [Kept.MEMORY, Kept.SAVED])
      stopsOf(f, `${name}, ${kept}`, way, sceneOf(f, way, left, kept).s)
}
function stopsOf(f: Findings, name: string, { end, act }: Way, s: Scene): void {
  const { world, task } = s.h
  const { core } = s.host
  if (!(core instanceof CheckedCore)) throw new Error("this build has no steps")
  let left = Infinity
  const doomed = new CheckedCore(core.modules, world.kernel, () => {
    if (left-- === 0) throw new Lost()
  })
  const host = new Host(doomed, task.slot, s.mapped.homes)
  const before = new Before(s)
  const first = lastPage(s, end)
  f.isTrue(
    `${name}: bytes of another file behind the end`,
    first.rest.every((byte) => byte === FOREIGN),
  )
  const count = { old: 0, new: 0 }
  for (let stop = 0, isLost = true; isLost && f.wrong.length === 0; stop++) {
    before.again()
    left = stop
    isLost = false
    try {
      act(s, host)
    } catch (error) {
      if (!(error instanceof Lost)) throw error
      isLost = true
    }
    left = Infinity
    if (isLost) {
      doomed.abandon()
      release(s, doomed.worker)
    }
    const what = `${name}, step ${stop}`
    const { rest, state } = lastPage(s, end)
    if (s.size === end) {
      count.old++
      f.equal(`${what}: the page has changed, and not the length`, state, first.state)
      continue
    }
    count.new++
    f.isTrue(
      `${what}: longer, and the page has ${counted(rest)}`,
      rest.every((byte) => byte === 0),
    )
  }
  console.log(`   ${name}: ${count.old} stops with the old length, ${count.new} with the new one`)
  f.isTrue(`${name}: both lengths were there`, count.old > 0 && count.new > 0)
  s.finish()
}

/** The Worker lives, and the disk has the new length. Then the computer stops, before the part is saved. */
export function appendsThenStops(f: Findings): void {
  const ways = Object.entries(appends).concat(Object.entries(overEnd), Object.entries(behindGap))
  const left = leftBehind["a program has stored behind the end"]!
  for (const kept of [Kept.SAVED, Kept.COLD])
    for (const [name, way] of ways) {
      const { s, volume } = sceneOf(f, way, left, kept)
      if (!volume) throw new Error("no disk")
      const { end, start = end } = way
      const what = `${name} from ${start}, end ${end}, ${kept}`
      s.host.serve = () => volume.disk.serveLoads()
      way.act(s, s.host)
      const { size } = s
      f.isTrue(`${what}: longer`, size > end)
      f.equal(`${what}: save`, volume.disk.commit(), 0)
      const bytes = readAgain(volume)
      f.equal(`${what}: length when it is opened again`, bytes.length, size)
      f.isTrue(
        `${what}: the bytes before`,
        bytes.subarray(0, start).every((byte) => byte === OLD),
      )
      const behind = bytes.subarray(end)
      f.isTrue(
        `${what}: opened again it has ${counted(behind)}`,
        behind.every((byte) => byte === 0 || byte === NEW),
      )
      s.finish()
    }
}
/** As after a crash: only what the disk was told to keep is there. */
function readAgain({ file }: Volume): Uint8Array {
  const { h, disk } = reopened(file.crashed(() => false))
  const before = parking.park
  parking.park = () => disk.serveLoads()
  try {
    return contentsOf(h, PATH)
  } finally {
    parking.park = before
  }
}

/** The file is written while nobody maps it. Its last page has bytes of another file then, which a home never gets. */
export function mappedLater(f: Findings): void {
  for (const isAgain of [false, true]) {
    const what = isAgain ? "mapped again after an append" : "mapped after it was written"
    const s = new Scene(f, { bytes: END, parts: isAgain ? [0] : [], before: leaveForeign })
    let end = END
    if (isAgain) {
      s.mapped.unmap()
      s.homes.length = 0
      const count = STAGE + 10
      s.host.writeAll(s.fd, END, filled(count, OLD))
      end += count
    }
    const { rest } = lastPage(s, end)
    f.isTrue(
      `${what}: bytes of another file`,
      rest.every((byte) => byte === FOREIGN),
    )
    s.homes.push(s.mapped.map(0))
    s.shows(`${what}: the bytes`, 0, end, OLD)
    const [home] = s.homes
    f.isTrue(
      `${what}: the home behind the end`,
      home!.bytes.subarray(end).every((byte) => byte === 0),
    )
    losesWorker(s, () => s.host.write(s.fd, end, bytes(STAGE)))
    f.equal(`${what}: longer`, s.size, end + STAGE)
    s.shows(`${what}, mapped: an append without its bytes`, end, end + STAGE, 0)
    s.mapped.unmap()
    s.homes.length = 0
    s.shows(`${what}, unmapped: an append without its bytes`, end, end + STAGE, 0)
    s.finish()
  }
}
