/** `ftruncate` and `pwrite` of a file with several mapped parts, on the real Rust core. Between two steps another Worker changes the
 * file, or the first one is gone. */
import { Open } from "../../../kernel/abi/wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { answerOf, valueOf } from "../../../kernel/core/reply.ts"
import { Step } from "../../../kernel/core/shared-numbers.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { PAGE, STEP_PAGES } from "../../../kernel/tables/store.ts"
import { makeWorld, stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { Volume } from "./disk-volume.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { READ } from "./mapping-fixture.ts"
import {
  abandoned,
  besideAnother,
  besideMapOnDisk,
  byPath,
  goesOn,
  manyPages,
  writesFewer,
  storedAndCut,
} from "./mapping-resize/abandoned.ts"
import { besideSave, hasRoomForSome } from "./mapping-resize/behind-gap.ts"
import { type Host, Lost, Need, PART, PIECE } from "./mapping-resize/host.ts"
import { afterJump, besideCut, thenAnother } from "./mapping-resize/kept.ts"
import {
  appendsThenStops,
  everyStopOfWrite,
  losesWorker,
  lostAppends,
  lostBehindGap,
  lostOverEnd,
  mappedLater,
} from "./mapping-resize/lost-write.ts"
import {
  besidePeer,
  longer,
  onlyReserved,
  onlyShorter,
  ordinaryDirect,
  pageCutsLong,
  stopsThenGrows,
  withPlaces,
} from "./mapping-resize/long.ts"
import {
  anotherThread,
  otherBehindDescriptor,
  otherByPath,
  otherInSameRow,
  sameFileAgain,
} from "./mapping-resize/other-file.ts"
import { appendsBetween, beginsAgain } from "./mapping-resize/page-version.ts"
import {
  betweenSteps,
  endsUnderLock,
  endsWithoutFile,
  saysWhen,
  tellsOnce,
} from "./mapping-resize/published.ts"
import {
  betweenCuts,
  givesUpShorter,
  mapsBetweenCuts,
  pageCutsAtOnce,
  pageCutsBesideOpen,
  saysShorter,
} from "./mapping-resize/shorter.ts"
import {
  filled,
  leaveBehindEnd,
  MANY_PAGES,
  NEW,
  OLD,
  PAGES_OF_PART,
  PATH,
  reserveBehind,
  Scene,
} from "./mapping-resize/scene.ts"
import { everyStop, longCut } from "./mapping-resize/stops.ts"
import { close, open } from "./programs.ts"
import { chooseCore } from "./version.ts"

const BOTH = 2 * PART
const Seal = { SHRINK: 2, GROW: 4, WRITE: 8 } as const
const Action = { Begin: 1, Continue: 2 } as const
const KEPT = -1
const ONE = filled(1, NEW)

/** After the first `count` steps the Worker of `host` does nothing any more. */
function dies(host: Host, count: number): void {
  host.between = (steps) => {
    if (steps === count) throw new Lost()
  }
}
/** Each way to make the file longer again. */
const regrowths: Readonly<Record<string, (s: Scene, host: Host) => void>> = {
  ftruncate: (s, host) => s.f.equal("a longer file", host.resize(s.fd, BOTH), 0),
  "a far pwrite"(s, host) {
    s.f.equal("the last byte", host.write(s.fd, BOTH - 1, filled(1, 0)), 1)
  },
  fallocate: (s, host) => s.f.equal("allocate", host.allocate(s.fd, 0, BOTH), 0),
  append(s, host) {
    const fd = s.h.open(PATH, { write: true, appends: true })
    s.f.isTrue("open to append", fd >= 0)
    const zeros = filled(AREA.STAGE_BYTES, 0)
    while (s.size < BOTH) {
      const done = host.write(fd, KEPT, zeros.subarray(0, BOTH - s.size))
      if (done <= 0) throw new Error(`append: ${done}`)
    }
    s.f.equal("close", close(s.h, fd), 0)
  },
}

/** Another Worker makes the file `other` bytes long after each step but the last. Whoever ends last decides. */
function againstPeer(f: Findings, from: number, to: number, other: number): void {
  for (let at = 1; ; at++) {
    const s = new Scene(f, { bytes: from })
    leaveBehindEnd(s, from)
    const peer = s.peer()
    let came = false
    s.host.between = (steps) => {
      if (steps !== at) return
      f.equal(`the peer from ${from} to ${other}`, peer.resize(s.fd, other), 0)
      came = true
    }
    f.equal(`from ${from} to ${to}`, s.resize(to), 0)
    const { size } = s
    const what = `from ${from} to ${to}, and ${other} after step ${at}`
    f.isTrue(`${what}: length ${size}`, size === to || (came && size === other))
    const kept = came ? Math.min(from, to, other) : Math.min(from, to)
    s.shows(what, 0, Math.min(kept, size), OLD)
    s.shows(`${what}, behind that`, Math.min(from, size), size, 0)
    f.equal(`${what}, grow`, s.resize(BOTH + PART), 0)
    s.shows(`${what}, behind the end`, Math.max(kept, size), BOTH + PART, 0)
    s.finish()
    if (!came) return
  }
}
function writesAgainstPeer(f: Findings, other: number, at: number): boolean {
  const s = new Scene(f, { bytes: PIECE })
  leaveBehindEnd(s, PIECE)
  const peer = s.peer()
  let came = false
  s.host.between = (steps) => {
    if (steps !== at) return
    f.equal("the peer", peer.resize(s.fd, other), 0)
    came = true
  }
  const what = `a write, and ${other} after step ${at}`
  f.equal(what, s.host.write(s.fd, BOTH - 1, ONE), 1)
  const kept = came ? Math.min(PIECE, other) : PIECE
  f.equal(`${what}: length`, s.size, came ? Math.max(BOTH, other) : BOTH)
  s.shows(`${what}: the old bytes`, 0, kept, OLD)
  s.shows(`${what}: the gap`, kept, BOTH - 1, 0)
  s.shows(`${what}: the byte`, BOTH - 1, BOTH, NEW)
  s.finish()
  return came
}
/** A shorter file, whose Worker does no more than `at` steps, and then a longer one by somebody else. */
function afterLoss(
  f: Findings,
  name: string,
  regrow: (s: Scene, host: Host) => void,
  at: number,
): boolean {
  const s = new Scene(f, { bytes: BOTH })
  const peer = s.peer()
  dies(s.host, at)
  let isLost = false
  try {
    f.equal("shrink", s.resize(1), 0)
  } catch (error) {
    if (!(error instanceof Lost)) throw error
    isLost = true
  }
  const what = `${name} after ${at} steps`
  f.isTrue(`${what}: length ${s.size}`, s.size === 1 || (isLost && s.size === BOTH))
  f.equal(`${what}: the peer`, peer.resize(s.fd, 1), 0)
  regrow(s, peer)
  f.equal(`${what}: length after that`, s.size, BOTH)
  s.shows(what, 0, 1, OLD)
  s.shows(`${what}, the rest`, 1, BOTH, 0)
  s.finish()
  return isLost
}

/** Somebody syncs after step `at`. Then the file is unmapped, and only its pages are left. */
function savedBetween(
  f: Findings,
  name: string,
  regrow: (s: Scene, host: Host) => void,
  at: number,
): boolean {
  const s = new Scene(f, { bytes: PIECE, size: 100 })
  let isSaved = false
  s.host.between = (steps) => {
    if (steps !== at) return
    s.mapped.save()
    isSaved = true
  }
  regrow(s, s.host)
  f.equal(`${name}: length`, s.size, BOTH)
  s.mapped.unmap()
  s.homes.length = 0
  s.shows(`${name}, saved after step ${at}: the old bytes`, 0, 100, OLD)
  s.shows(`${name}, saved after step ${at}: the rest`, 100, BOTH, 0)
  s.finish()
  return isSaved
}
const cases: Cases = {
  "a longer file is charged and cleared in both parts, and its length changes once"(f) {
    const s = new Scene(f, { bytes: PIECE })
    leaveBehindEnd(s, PIECE)
    const { left, host } = s
    const lengths = new Set<number>()
    host.between = () => lengths.add(s.size)
    f.equal("grow", s.resize(BOTH), 0)
    f.equal("lengths", Array.from(lengths).join(), String(PIECE))
    f.equal("length", s.size, BOTH)
    const map = 1
    f.equal("charged", left - s.left, 2 * PAGES_OF_PART - PIECE / PAGE + map)
    s.shows("before the old end", 0, PIECE, OLD)
    s.shows("behind it", PIECE, BOTH, 0)
    s.finish()
  },
  "a shorter file is short at once, and then each home is cleared"(f) {
    const s = new Scene(f, { bytes: BOTH })
    const { left, host } = s
    const lengths: number[] = []
    host.between = () => lengths.push(s.size)
    f.equal("shrink", s.resize(100), 0)
    f.equal("lengths after the start", new Set(lengths.slice(1)).size, 1)
    f.equal("length after the first step", lengths[1], 100)
    const map = 1
    f.equal("given back", s.left - left, 2 * PAGES_OF_PART - 1 + map)
    s.shows("what is left", 0, 100, OLD)
    f.equal("grow again", s.resize(BOTH), 0)
    s.shows("behind the short end", 100, BOTH, 0)
    s.finish()
  },
  "only what a writable part shows is charged"(f) {
    const parts = [0, 3 * PART]
    const s = new Scene(f, { size: 1, parts })
    const { left } = s
    f.equal("grow over a gap", s.resize(5 * PART), 0)
    const map = 1
    // The first page is charged already.
    f.equal("charged", left - s.left, 2 * PAGES_OF_PART - 1 + map)
    s.shows("all of it", 1, 5 * PART, 0)
    s.finish()
  },
  "a file that is mapped to be read stays sparse"(f) {
    const s = new Scene(f, { size: 1, parts: [] })
    s.homes.push(s.mapped.map(0, READ), s.mapped.map(PART, READ))
    leaveBehindEnd(s, 1)
    const { left } = s
    f.equal("grow", s.resize(BOTH), 0)
    f.equal("charged", left - s.left, 0)
    s.shows("all of it", 1, BOTH, 0)
    s.finish()
  },
  "no room for the second part leaves the length, the bytes and the count"(f) {
    const limit = PAGES_OF_PART + 5
    const s = new Scene(f, { bytes: PIECE, limit })
    leaveBehindEnd(s, PIECE)
    const { left, host } = s
    f.equal("grow", s.resize(BOTH), -Errno.NOSPC)
    f.equal("length", s.size, PIECE)
    f.equal("room", s.left, left)
    f.equal("a write far behind", host.write(s.fd, BOTH - 1, ONE), -Errno.NOSPC)
    f.equal("length after that", s.size, PIECE)
    f.equal("room after that", s.left, left)
    s.shows("the old bytes", 0, PIECE, OLD)
    f.equal("grow in the first part", s.resize(PART), 0)
    s.shows("the rest of it", PIECE, PART, 0)
    s.finish()
  },
  "somebody takes the room between two batches"(f) {
    const s = new Scene(f, { bytes: 1, parts: [0, PART, BOTH, 3 * PART, 4 * PART], limit: 100 })
    const { left, host, h } = s
    let taken = 0
    host.between = (steps) => {
      if (steps !== 2) return
      const before = s.left
      const other = open(h, "/open/other", Open.CREAT)
      f.isTrue("a batch is charged", before < left)
      for (let at = 0; host.write(other, at, filled(PAGE, NEW)) > 0; at += PAGE) continue
      taken = before - s.left
      f.equal("close", close(h, other), 0)
    }
    f.equal("grow", s.resize(5 * PART), -Errno.NOSPC)
    f.isTrue("the other file has pages", taken > 0)
    f.equal("length", s.size, 1)
    f.equal("the batch is back", s.left, left - taken)
    s.finish()
  },
  "a write far behind the end clears both parts and changes the length once"(f) {
    const s = new Scene(f, { bytes: PIECE })
    leaveBehindEnd(s, PIECE)
    const { host } = s
    const lengths = new Set<number>()
    host.between = () => lengths.add(s.size)
    f.equal("write", host.write(s.fd, BOTH - 9, ONE), 1)
    f.equal("lengths", Array.from(lengths).join(), String(PIECE))
    f.equal("length", s.size, BOTH - 8)
    s.shows("the old bytes", 0, PIECE, OLD)
    s.shows("the gap", PIECE, BOTH - 9, 0)
    s.shows("the byte", BOTH - 9, BOTH - 8, NEW)
    s.finish()
  },
  "a write over the border of two parts is short"(f) {
    const s = new Scene(f, { bytes: 10 })
    const { host } = s
    f.equal("up to the border", host.write(s.fd, PART - 3, filled(8, NEW)), 3)
    f.equal("length", s.size, PART)
    s.shows("the gap", 10, PART - 3, 0)
    s.shows("the prefix", PART - 3, PART, NEW)
    f.equal("the rest", host.write(s.fd, PART, filled(5, NEW)), 5)
    s.shows("both", PART - 3, PART + 5, NEW)
    s.finish()
  },
  "a write goes behind both parts"(f) {
    const s = new Scene(f, { bytes: 10 })
    leaveBehindEnd(s, 10)
    f.equal("write", s.host.write(s.fd, BOTH + PAGE, ONE), 1)
    f.equal("length", s.size, BOTH + PAGE + 1)
    s.shows("the gap", 10, BOTH + PAGE, 0)
    s.shows("the byte", BOTH + PAGE, BOTH + PAGE + 1, NEW)
    s.finish()
  },
  "an allocation behind the end clears both parts, or leaves the length"(f) {
    const s = new Scene(f, { bytes: PIECE, limit: 2 * PAGES_OF_PART + 5 })
    leaveBehindEnd(s, PIECE)
    const { host, left } = s
    f.equal("no room", host.allocate(s.fd, 0, 3 * PART), -Errno.NOSPC)
    f.equal("length", s.size, PIECE)
    f.equal("room", s.left, left)
    f.equal("allocate the second part", host.allocate(s.fd, PART, PART), 0)
    f.equal("length after that", s.size, BOTH)
    s.shows("the old bytes", 0, PIECE, OLD)
    s.shows("the rest", PIECE, BOTH, 0)
    s.finish()
  },
  "a seal between two steps ends a resize"(f) {
    for (const [seal, bytes, size] of [
      [Seal.GROW, PIECE, BOTH],
      [Seal.SHRINK, PART + PAGE, 1],
    ] as const) {
      const s = new Scene(f, { bytes, isSealable: true })
      const { host, left } = s
      host.between = (steps) => {
        if (steps !== 1) return
        f.equal("seal", host.calls.add_seals(host.caller, s.fd, seal), 0)
      }
      f.equal("resize", s.resize(size), -Errno.PERM)
      f.equal("length", s.size, bytes)
      f.equal("room", s.left, left)
      s.shows("the bytes", 0, bytes, OLD)
      s.finish()
    }
  },
  "a peer changes the length between any two steps"(f) {
    for (const [from, to] of [
      [PIECE, BOTH],
      [BOTH, PIECE],
    ] as const)
      for (const other of [0, PIECE + 7, PART + PIECE, BOTH, BOTH + PART])
        againstPeer(f, from, to, other)
  },
  "a peer changes the length while a write is prepared"(f) {
    for (const other of [0, PIECE + 7, PART + PIECE, BOTH, BOTH + PART])
      for (let at = 1; writesAgainstPeer(f, other, at); at++) continue
  },
  "a late clear leaves what a peer has written since"(f) {
    for (let at = 2; ; at++) {
      const s = new Scene(f, { bytes: BOTH })
      const peer = s.peer()
      let wrote = false
      s.host.between = (steps) => {
        if (steps !== at) return
        peer.writeAll(s.fd, PIECE, filled(PIECE, NEW))
        peer.writeAll(s.fd, PART + PIECE, filled(PIECE, NEW))
        wrote = true
      }
      f.equal("shrink", s.resize(1), 0)
      if (!wrote) {
        f.isTrue("a step between two homes", at > 3)
        s.finish()
        return
      }
      f.equal(`length at ${at}`, s.size, PART + 2 * PIECE)
      s.shows(`the gap at ${at}`, 1, PIECE, 0)
      s.shows(`the first piece at ${at}`, PIECE, 2 * PIECE, NEW)
      s.shows(`the second gap at ${at}`, 2 * PIECE, PART + PIECE, 0)
      s.shows(`the second piece at ${at}`, PART + PIECE, PART + 2 * PIECE, NEW)
      s.finish()
    }
  },
  "the old bytes never come back after a Worker is gone"(f) {
    for (const [name, regrow] of Object.entries(regrowths))
      for (let at = 1; afterLoss(f, name, regrow, at); at++) continue
  },
  "a write at the end that loses its Worker shows at most one stage of the same file"(f) {
    lostAppends(f)
  },
  "a write over the end that loses its Worker shows at most one stage of the same file"(f) {
    lostOverEnd(f)
  },
  "a write behind a gap shows nothing old when it loses its Worker"(f) {
    lostBehindGap(f)
  },
  "a write is saved, and the computer stops before its part is"(f) {
    appendsThenStops(f)
  },
  "a file that is mapped after it was written shows no other one"(f) {
    mappedLater(f)
  },
  "a write clears the page of the end with the new length, at every step"(f) {
    everyStopOfWrite(f)
  },
  "a file is not longer yet when the Worker that clears its only part is gone"(f) {
    const ways: readonly ((s: Scene) => void)[] = [
      (s) => s.resize(PART),
      (s) => s.host.write(s.fd, PART - 1, ONE),
    ]
    for (const grow of ways) {
      const s = new Scene(f, { bytes: PIECE, parts: [0] })
      leaveBehindEnd(s, PIECE)
      losesWorker(s, () => grow(s))
      f.equal("length", s.size, PIECE)
      f.equal("grow", s.resize(PART), 0)
      s.shows("the old bytes", 0, PIECE, OLD)
      s.shows("the rest", PIECE, PART, 0)
      s.finish()
    }
  },
  "a save between two steps leaves no old tail in the pages"(f) {
    for (const [name, regrow] of Object.entries(regrowths))
      for (let at = 1; savedBetween(f, name, regrow, at); at++) continue
  },
  "a part that comes between two steps leaves no old tail in the pages"(f) {
    for (let at = 1; ; at++) {
      // The page with the end has old bytes behind that.
      const s = new Scene(f, { bytes: PIECE, size: 100, parts: [PART, BOTH] })
      let came = false
      s.host.between = (steps) => {
        if (steps !== at) return
        s.homes.push(s.mapped.map(0))
        came = true
      }
      f.equal("grow", s.resize(BOTH + PART), 0)
      s.mapped.unmap()
      s.homes.length = 0
      s.shows(`a part after step ${at}`, 100, BOTH + PART, 0)
      s.finish()
      if (!came) return
    }
  },
  "a longer file is done at once, however many pages are reserved behind it"(f) {
    const s = new Scene(f, { bytes: 100, parts: [0], world: makeWorld(false, MANY_PAGES) })
    const { host, fd } = s
    reserveBehind(s, 2 * STEP_PAGES)
    const peer = s.peer()
    let end = PART
    // If anything is left to do once the length is new, a peer can append before that.
    host.between = () => {
      if (s.size < PART) return
      end = s.size + 1
      f.equal("append", peer.write(fd, end - 1, ONE), 1)
    }
    f.equal("grow", host.resize(fd, PART), 0)
    f.isTrue("it took steps", host.steps > 1)
    f.equal("what a peer has appended stays", s.size, end)
    s.shows("the new bytes", 100, PART, 0)
    s.finish()
  },
  "the file that a truncate by its path keeps is resized and let go"(f) {
    const s = new Scene(f, { bytes: BOTH })
    const { h } = s
    const { kernel, store, at } = h.world
    const { slot } = h.task
    const opens = store.slice(at.inode, at.page).join()
    f.equal("resize", byPath(s, s.host, slot, 5), 0)
    f.equal("the file is let go", kernel.proc(slot, P.Cuts), 0)
    f.isTrue("the row has changed", opens !== store.slice(at.inode, at.page).join())
    f.equal("length", s.size, 5)
    s.finish()
  },
  "a call that ends between any two steps leaves nothing charged": abandoned,
  "a call goes on after a handler has let go of its file": goesOn,
  "a call stops without a word before one for another file": thenAnother,
  "a call stops without a word before a shorter one for the same file": sameFileAgain,
  "a handler puts another file behind the descriptor": otherBehindDescriptor,
  "another thread closes the descriptor or puts another file there": anotherThread,
  "a handler puts a new file into the row of the first": otherInSameRow,
  "a handler cuts another file by its path": otherByPath,
  "a step says that a shorter length is there from then on": saysWhen,
  "other calls come between two steps of a shrink whose length is there": betweenSteps,
  "who watches a file hears once of its new length": tellsOnce,
  "a shrink whose length is there ends while somebody has the lock": endsUnderLock,
  "a step of a long shrink says that a length in between is there": saysShorter,
  "other calls come between two edits of a long shrink": betweenCuts,
  "who watches a file hears of a long shrink that is given up, and it begins anew": givesUpShorter,
  "a program maps a file in the middle of a long cut": mapsBetweenCuts,
  "the page cuts a long file that nobody has mapped without a step that others see": pageCutsAtOnce,
  "the page cuts what it could not open with O_TRUNC": pageCutsBesideOpen,
  "a shrink whose length is there needs nobody to hold its file": endsWithoutFile,
  "a handler in the middle of a long cut stops a resize of its own": besideCut,
  "a resize works after a handler has jumped out of a long cut": afterJump,
  "a long file only gets shorter, edit by edit": onlyShorter,
  "a long cut stops between two edits, and somebody makes the file longer"(f) {
    stopsThenGrows(f, longer)
  },
  "a peer changes the length between two edits of a long cut": besidePeer,
  "a cut to the same length frees what an allocation has left": onlyReserved,
  "the page cuts a long file that somebody appends to": pageCutsLong,
  "an ordinary cut frees the pages in the row when the map is only on disk": ordinaryDirect,
  "another thread charges anew what goes with an abandoned call": besideAnother,
  "another thread stores in the file and cuts it again while a call makes it longer": storedAndCut,
  "a call is abandoned while the map of its file is only on disk": besideMapOnDisk,
  "a write that has got shorter leaves nothing charged": writesFewer,
  "a write behind a gap has room for its first page only": hasRoomForSome,
  "a long write behind a gap changes the page that the disk is saving": besideSave,
  "the page cuts nothing off that it has not seen": appendsBetween,
  "the page makes the same call again after it has given up": beginsAgain,
  "more pages than one change can free go with an abandoned call": manyPages,
  "an answer of more after a resize begins none"(f) {
    const s = new Scene(f, { bytes: PIECE, world: makeWorld(false, MANY_PAGES) })
    const { host, h, fd } = s
    const { calls, caller } = host
    f.equal("ask", valueOf(calls.truncate(caller, fd, BigInt(BOTH), Step.MORE)), 1)
    f.equal("tag", host.tag, Need.Resize)
    f.equal("begin", calls.mapping_resize(caller, fd, Action.Begin), 1)
    f.isTrue("the tag is used up", host.tag !== Need.Resize)
    f.equal("begin again", calls.mapping_resize(caller, fd, Action.Begin), -Errno.INVAL)
    // Nobody goes on with that one. The next call is about another file, which takes several steps.
    f.equal("ask again", valueOf(calls.truncate(caller, fd, BigInt(BOTH), Step.MORE)), 1)
    const long = open(h, "/open/long", Open.CREAT)
    for (let page = 0; page <= STEP_PAGES; page++) {
      const reply = calls.write(caller, long, page * PAGE, 1, Step.WHOLE)
      if (answerOf(reply) !== 0) throw new Error(`page ${page}: ${answerOf(reply)}`)
    }
    f.equal("more to cut", valueOf(calls.truncate(caller, long, 0n, Step.MORE)), 1)
    f.isTrue("it asks for no resize", host.tag !== Need.Resize)
    f.equal("no resize begins", calls.mapping_resize(caller, long, Action.Begin), -Errno.INVAL)
    f.equal("the rest", host.resize(long, 0), 0)
    f.equal("close", close(h, long), 0)
    f.equal("the first file", s.size, PIECE)
    s.finish()
  },
  "a file is emptied as it is opened"(f) {
    const s = new Scene(f, { bytes: BOTH })
    const { host, h, fd } = s
    const { opened, asks } = host.empty(PATH)
    f.isTrue("opened", opened >= 0)
    f.isTrue("the answer of open asks for no resize", !asks)
    f.equal("length", s.size, 0)
    f.equal("close", close(h, opened), 0)
    f.equal("grow", host.resize(fd, BOTH), 0)
    s.shows("all of it", 0, BOTH, 0)
    s.finish()
  },
  "a Worker is ended at every step of a file in memory"(f) {
    everyStop(f, regrowths, () => new Scene(f, { bytes: BOTH - PIECE }))
  },
  "a Worker is ended at every step of a long cut"(f) {
    everyStop(f, regrowths, () => withPlaces(f), [longCut])
  },
  "a Worker is ended at every step of a saved file"(f) {
    everyStop(
      f,
      regrowths,
      () => new Scene(f, { bytes: BOTH - PIECE, world: new Volume().h.world }),
    )
  },
}

stopClock()
const core = coreNamed(process.env.LAB_CORE)
await chooseCore(core, coreFile)
await runCases(cases, (name) => core === Core.RUST && name.includes("every step"))
