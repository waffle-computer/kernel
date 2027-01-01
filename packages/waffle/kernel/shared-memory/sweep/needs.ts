import { AREA } from "../../core/area.ts"
import { longOf } from "../../core/reply.ts"
import { Answer, type RustCore } from "../../core.ts"
import { PAGE_OWNER } from "../../tables/layout.ts"
import { ROOM_TRIES } from "../../tables/store.ts"
import { ENOSPC } from "../../../core/control/errno.ts"
import type { PageLoader } from "../../../store/disk/disk-loads.ts"
import type { Allowance } from "./allowance.ts"
import { pause } from "../delivery/mail.ts"
import type { PartWait, Steps } from "./steps.ts"

/**
 * So long a part waits for pages that stay for programs. Whoever has asked for one needs far less for its turn. It is for one need of one
 * part. Parts wait side by side, so many of them take no longer, and room that another one finds doesn't make this one wait on.
 */
const LONGEST_MS = 2000

/** How an owner gets the page or the room that a save lacks. */
export interface Needs<T> {
  /** Under Busy, directly after the call that lacks it. It neither waits nor makes another call for the part. */
  capture(caller: number, asked: number): T
  /** After Busy. 0 when the save may try again, or a negative errno. */
  bring(caller: number, need: T): Steps<number, PartWait>
}

interface Asking {
  /** One number in two halves, see `longOf`. */
  ask_disk_alone(caller: number, asked: number): number
  is_brought_alone(caller: number, ticket: bigint): number
}

/** For the page and for Workers with programs: a question in the Worker's own row, which belongs to no thread. */
export function askDisk(core: RustCore): Needs<bigint> {
  const calls = core.kernel as unknown as Asking
  const ask = (caller: number, asked: number): bigint =>
    longOf(calls.ask_disk_alone(caller, asked), core.more)
  const counts = core.worker === PAGE_OWNER ? pageCounts(core) : undefined
  return {
    capture(caller, asked) {
      if (!counts) return ask(caller, asked)
      // Rust counts for the page by itself, across all that the page does. That count belongs to its other calls.
      const before = counts.slice()
      counts[0] = asked
      try {
        return ask(caller, asked)
      } finally {
        counts.set(before)
      }
    },
    *bring(caller, ticket) {
      if (ticket < 0n) return Number(ticket)
      for (;;) {
        const answer = calls.is_brought_alone(caller, ticket)
        if (answer !== 0) return Math.min(answer, Answer.DONE)
        // Nobody is woken for that row.
        yield { settles: pause() }
      }
    },
  }
}

/** How often the page has asked, and the ticket of the save that it has asked for. */
const pageCounts = ({ stage }: RustCore): Int32Array => areaWords(stage, AREA.ASKED_BEFORE, 2)

const areaWords = (stage: Uint8Array, at: number, count: number): Int32Array =>
  new Int32Array(stage.buffer, stage.byteOffset - AREA.STAGE + at, count)

interface DiskNeed {
  /** All that the disk had for this round is used. */
  readonly isForPlaces: boolean
  /** There was room for this step already, and it has not come further since. */
  readonly isRefusedAgain: boolean
  readonly inode: number
  readonly first: number
  readonly count: number
  readonly asked: number
}

/** What a volume brings into memory for its own Worker. */
export interface DiskLoader extends PageLoader {
  /** It may write changed pages for that. */
  room(pages: number): number
  /** The last time there was none, but pages stay for programs that have asked for them. Once these had their turn there is some. */
  isRoomKept(): boolean
  /** The same without a write: only pages leave that a flush has saved. */
  savedRoom(pages: number): number
  /** In the last save: so many pages may change before the disk's next one. `undefined`: none yet, but perhaps after it. */
  placesForMapped(): number | undefined
  /** In every other save: so many pages may change now. To find some it may write and save what has changed. */
  placesInSave(): number
}

/**
 * The disk Worker brings it itself. It would wait for ever for an answer to its own question. To make room it can write changed pages,
 * but only while it may. Else the next save of the disk has to come first. One of these is for a single pass through a part.
 */
export function bringFromDisk(
  { stage }: RustCore,
  loader: DiskLoader,
  allowed: Allowance,
): Needs<DiskNeed> {
  const [of, at, many] = [AREA.NEED_OF, AREA.NEED_FIRST, AREA.NEED_COUNT].map((word) =>
    areaWords(stage, word, 1),
  ) as [Int32Array, Int32Array, Int32Array]
  let hadRoom = false
  return {
    capture(_caller, asked) {
      // The pass has come further since the last answer.
      if (asked === 0) hadRoom = false
      return {
        isForPlaces: allowed.isUsedUp,
        isRefusedAgain: hadRoom,
        inode: of[0]!,
        first: at[0]!,
        count: many[0]!,
        asked,
      }
    },
    *bring(_caller, { isForPlaces, isRefusedAgain, inode, first, count, asked }) {
      if (isForPlaces) return yield* morePlaces(loader, allowed)
      if (asked >= ROOM_TRIES) return -ENOSPC
      const loaded = first < 0 ? -ENOSPC : loader.load(inode, first, count)
      if (loaded !== -ENOSPC) return loaded
      // There was room, and programs were faster, or more is missing than was said. Asked again before the disk's next save, it would
      // only use up the tries.
      if (isRefusedAgain && !allowed.mayWrite) yield { turn: true }
      let errno = yield* makeRoom(loader, allowed, Math.max(1, count))
      const end = performance.now() + LONGEST_MS
      // The page can be left in that turn, and the last save has its own way to wait. For any other save the limit is what makes it end:
      // a page may stay for somebody who never comes back for it. The part keeps its bytes then, and gets its next try as after any
      // other failure.
      while (
        errno === -ENOSPC &&
        allowed.mayWrite &&
        loader.isRoomKept() &&
        performance.now() < end
      ) {
        yield { turn: true }
        errno = yield* makeRoom(loader, allowed, Math.max(1, count))
      }
      hadRoom = errno === Answer.DONE
      return errno
    },
  }
}

function* morePlaces(loader: DiskLoader, allowed: Allowance): Steps<number, PartWait> {
  // Each question can be a save with several flushes, so the disk's loop looks in between whether the page is left. Only once what was
  // given is used up: with a turn before its use others could take it each time, and this file would never come further. And not in the
  // loop below, so it is one turn for each question.
  if (allowed.mayWrite && allowed.wasGiven) yield { turn: true }
  while (allowed.isUsedUp) {
    if (allowed.isFull) return -ENOSPC
    if (allowed.mayWrite) allowed.give(loader.placesInSave())
    else yield { turn: true }
  }
  return Answer.DONE
}

function* makeRoom(loader: DiskLoader, allowed: Allowance, pages: number): Steps<number, PartWait> {
  while (!allowed.mayWrite) {
    if (loader.savedRoom(pages) === Answer.DONE) return Answer.DONE
    if (allowed.isFull) return -ENOSPC
    yield { turn: true }
  }
  const errno = loader.room(pages)
  // It may have written changed pages, and then the disk has fewer places than before.
  if (errno === Answer.DONE) allowed.give(loader.placesInSave())
  return errno
}
