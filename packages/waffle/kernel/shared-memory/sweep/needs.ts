import { AREA } from "../../core/area.ts"
import {
  Answer,
  LOAD_ROOM,
  PAGE_OWNER,
  type PageLoader,
  ROOM_TRIES,
  type RustCore,
} from "../../core.ts"
import { ENOSPC } from "../../../core/control/errno.ts"
import { type PartWait, pause, type Steps } from "./steps.ts"

/** How an owner gets the page or the room that a save lacks. */
export interface Needs<T> {
  /** Under Busy, directly after the call that lacks it. It neither waits nor makes another call for the part. */
  capture(caller: number, asked: number): T
  /** After Busy. 0 when the save may try again, or a negative errno. */
  bring(caller: number, need: T): Steps<number, PartWait>
}

interface Asking {
  ask_disk_alone(caller: number, asked: number): bigint
  is_brought_alone(caller: number, ticket: bigint): number
}

/** For the page and for Workers with programs: a question in the Worker's own row, which belongs to no thread. */
export function askDisk(core: RustCore): Needs<bigint> {
  const calls = core.kernel as unknown as Asking
  const counts = core.worker === PAGE_OWNER ? pageCounts(core) : undefined
  return {
    capture(caller, asked) {
      if (!counts) return calls.ask_disk_alone(caller, asked)
      // Rust counts for the page by itself, across all that the page does. That count belongs to its other calls.
      const before = counts.slice()
      counts[0] = asked
      try {
        return calls.ask_disk_alone(caller, asked)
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
  readonly inode: number
  readonly first: number
  readonly count: number
  readonly asked: number
}

/** What a volume brings into memory for its own Worker. */
export interface DiskLoader extends PageLoader {
  /** It may write changed pages for that. */
  room(pages: number): number
  /** The same without a write: only pages that are saved leave. */
  savedRoom(pages: number): number
}

/**
 * The disk Worker brings it itself. It would wait for ever for an answer to its own question. To make room it can write changed pages,
 * but only while `mayWrite` says so. Else the next save of the disk has to come first.
 */
export function bringFromDisk(
  { stage }: RustCore,
  loader: DiskLoader,
  mayWrite: () => boolean,
): Needs<DiskNeed> {
  const [of, at, many] = [AREA.NEED_OF, AREA.NEED_FIRST, AREA.NEED_COUNT].map((word) =>
    areaWords(stage, word, 1),
  ) as [Int32Array, Int32Array, Int32Array]
  return {
    capture: (_caller, asked) => ({ inode: of[0]!, first: at[0]!, count: many[0]!, asked }),
    *bring(_caller, { inode, first, count, asked }) {
      if (asked >= ROOM_TRIES) return -ENOSPC
      // A full disk. Only its own next save can find room there.
      if (first < 0 && first !== LOAD_ROOM) return -ENOSPC
      const errno = first === LOAD_ROOM ? -ENOSPC : loader.load(inode, first, count)
      if (errno !== -ENOSPC) return errno
      while (!mayWrite()) {
        if (loader.savedRoom(count) === Answer.DONE) return Answer.DONE
        yield { turn: true }
      }
      return loader.room(count)
    },
  }
}
