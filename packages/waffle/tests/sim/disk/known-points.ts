import type { RunReport } from "../engine.ts"
import { DiskCheck } from "./checks.ts"
import { FIRST_DATE } from "./states.ts"

/**
 * Points of the sweep where the store is known to be wrong and not repaired yet. The sweep goes on past one only when it fails in exactly
 * this way. A point that passes makes it fail, so whoever repairs the store takes the points out.
 */
interface KnownFault {
  readonly property: string
  readonly isIt: (detail: string, cause: string) => boolean
  readonly points: readonly string[]
}

/** The steps of each event, in the way the sweep prints them. `49-60` is all of them from 49 to 60. */
type Steps = Readonly<Record<string, string>>

const stepsIn = (list: string): readonly number[] =>
  list.split(" ").flatMap((part) => {
    const [first = 0, last = first] = part.split("-").map(Number)
    return Array.from({ length: last - first + 1 }, (_, i) => first + i)
  })
const pointsOf = (steps: Steps, ...turns: readonly string[]): readonly string[] =>
  turns.flatMap((turn) =>
    Object.entries(steps).flatMap(([event, list]) =>
      stepsIn(list).map((step) => `${turn}/${event}/${step}`),
    ),
  )

/** These all refuse the same read. */
const FIFTH_READ_FAILS: Steps = {
  broken: "4",
  "broken-power": "4",
  full: "4",
  "full-long": "4",
  "torn-in-mark": "4",
  "torn-after-mark": "4",
  "torn-twice": "4",
  "torn-power": "4",
}
/** The second look at the first root record fails. */
const FOURTH_READ_FAILS: Steps = {
  broken: "3",
  "broken-power": "3",
  full: "3",
  "full-long": "3",
  "torn-in-mark": "3",
  "torn-after-mark": "3",
  "torn-twice": "3",
  "torn-power": "3",
  "torn-hide": "3",
}
/** The tab that leaves the commit out ends before it has saved one of its own, or hides before that. */
const ENDS_BEFORE_ITS_COMMIT: Steps = {
  kill: "49-60",
  "kill-torn": "48-59",
  "power-none": "51-61",
  "power-only-last": "49 51-60",
  "power-only-before": "49-60",
  "power-except-last": "50-61",
  "power-except-before": "51-61",
  "power-except-third": "50-61",
  broken: "10 12 14 28 30 32 34 36 38 40 42 44 46 49-59",
  "broken-power": "10 12 14 28 30 32 34 36 38 40 42 44 46 49 51-59 61",
  full: "10 12 14 28 30 32 34 36 38 40 42 44 46 49-59",
  "full-long": "8 21-25 49-59",
  "torn-in-mark": "10 12 14 28 30 32 34 36 38 40 42 44 46 49-59",
  "torn-after-mark": "10 12 14 28 30 32 34 36 38 40 42 44 46 49-59",
  "torn-twice": "10 12 14 27-28 30 32 34 36 38 40 42 44 46 48-59",
  "torn-power": "10 12 14 28 30 32 34 36 38 40 42 44 46 49 51-59 61",
  "torn-hide": "10 12 14 28 30 32 34 36 38 40 42 44 46 49-59",
  hide: "10-59",
  "hide-look": "10-59",
  "hide-visit-dies": "10-59",
}

/** The same, and the next new file is one of the program that visits. */
const HIDES_FOR_A_VISITOR: Steps = { "hide-visit": "10-59" }

/**
 * A mount can't read a block, so it shows a new file of a commit that was never saved. A later mount leaves that commit out and wipes it,
 * and ends before it has saved a commit of its own. Then nothing tells of the file any more, and the next new one, which is at this path,
 * gets the same number.
 */
const numberComesBack = (path: string, ...points: readonly (readonly string[])[]): KnownFault => ({
  property: DiskCheck.GIVES,
  isIt: (detail) =>
    detail.startsWith(`${path} has number `) && detail.endsWith(", which another file had"),
  points: points.flat(),
})

/** The start of a mount can't read one of the two root records. */
const SECOND_READ_FAILS: Steps = {
  broken: "1",
  "broken-power": "1",
  full: "1",
  "full-long": "3",
  "torn-in-mark": "1",
  "torn-after-mark": "1",
  "torn-twice": "1 3",
}
const WITH_POWER_CUT: Steps = { ...SECOND_READ_FAILS, "torn-power": "1" }
const WITH_POWER_CUT_OR_HIDDEN: Steps = { ...WITH_POWER_CUT, "torn-hide": "1" }
/** The same with the other record. */
const FIRST_READ_FAILS: Steps = {
  broken: "0",
  "broken-power": "0",
  full: "0",
  "full-long": "3",
  "torn-in-mark": "0",
  "torn-after-mark": "0",
  "torn-power": "0",
  "torn-twice": "3",
}
/** And with either of them. */
const ONE_OF_TWO_READS_FAILS: Steps = {
  broken: "0-1",
  "broken-power": "0-1",
  full: "0-1",
  "full-long": "3",
  "torn-in-mark": "0-1",
  "torn-after-mark": "0-1",
  "torn-power": "0-1",
  "torn-twice": "1 3",
}

/**
 * A mount can't read a root record, and the page hears that the last commit may be missing. Then the mount can't read contents of that
 * commit either, so what was changed before it may be missing too. The page doesn't hear that earlier time, so many ms after the run began,
 * because it was told of a doubt already. The file gives an error, and the next mount tells the right time.
 */
const earlierTimeUntold = (ms: number, ...points: readonly (readonly string[])[]): KnownFault => ({
  property: DiskCheck.OPENS,
  isIt: (detail) =>
    detail.startsWith(`it says that changes since ${FIRST_DATE + ms} are missing\n`),
  points: points.flat(),
})

/** The same warning before and after the block changes hands. Each time only its current file gives EIO. */
const lateOnReusedBlock = (turn: number, ms: number, path: string): KnownFault => ({
  property: DiskCheck.OPENS,
  isIt: (detail, cause) =>
    cause === "a volume does not open" &&
    detail === `it says that changes since ${FIRST_DATE + ms} are missing\n${path}: errno 29`,
  points: pointsOf(WITH_POWER_CUT_OR_HIDDEN, `block-that-is-gone-is-used-again/${turn}`),
})

/**
 * WebKit's network process restarts while a new volume asks for its first room. The next writes that need more room answer ENOSPC until
 * the disk Worker asks again, although the disk has room.
 */
const fullThoughThereIsRoom = (write: string, events: Steps): KnownFault => ({
  property: DiskCheck.REPLIES,
  isIt: (detail, cause) =>
    cause === "a call failed that no fault of the disk can reach" &&
    detail === `write ${write}: errno 51`,
  points: pointsOf(events, "restart-sounds-like-a-full-disk/0"),
})
const inEachRestart = (step: string): Steps =>
  Object.fromEntries(
    [
      "moved-fault-0",
      "broken",
      "broken-power",
      "full",
      "full-long",
      "torn-in-mark",
      "torn-after-mark",
      "torn-twice",
      "torn-power",
      "torn-hide",
    ].map((event) => [event, step]),
  )

const FAULTS: readonly KnownFault[] = [
  lateOnReusedBlock(1, 0, "/a"),
  lateOnReusedBlock(3, 1016, "/c"),
  {
    // Read 3 fails. The mount forgets the fragment it saw on the first read and treats it as another writer's on reopen.
    property: DiskCheck.GOES_ON,
    isIt: (detail, cause) =>
      cause === "a mount ends though nobody else was there" &&
      detail ===
        "Error: somebody else has written to this volume, or a root record is there in part",
    points: pointsOf(FOURTH_READ_FAILS, "old-piece-of-a-root-record/1"),
  },
  fullThoughThereIsRoom("/a, 65536 bytes at 1310720", { "moved-fault-0": "13" }),
  fullThoughThereIsRoom("/a, 65536 bytes at 2293760", { "moved-fault-0": "14" }),
  fullThoughThereIsRoom("/b, 65536 bytes at 655360", inEachRestart("15")),
  fullThoughThereIsRoom("/b, 65536 bytes at 1638400", inEachRestart("16")),
  numberComesBack(
    "/z",
    pointsOf(FIFTH_READ_FAILS, "wipe-is-lost/1", "wipe-is-not-flushed/1"),
    pointsOf({ ...FIFTH_READ_FAILS, "moved-fault-0": "4" }, "wipe-is-forgotten/1"),
    pointsOf(ENDS_BEFORE_ITS_COMMIT, "rejected-commit-cannot-be-read-once/2"),
  ),
  numberComesBack("/v", pointsOf(HIDES_FOR_A_VISITOR, "rejected-commit-cannot-be-read-once/2")),
  earlierTimeUntold(
    0,
    pointsOf(
      WITH_POWER_CUT_OR_HIDDEN,
      "block-in-doubt-has-a-twin/1",
      "block-in-doubt-is-used-again-by-its-own-tab/1",
      "block-in-doubt-is-written-again/1",
      "block-of-a-deleted-file-stays-unreadable/1",
      "commit-written-again-stays-unreadable/1",
      "doubt-in-two-tabs-and-a-torn-record-of-a-seen-loss/1",
      "doubt-in-two-tabs-and-a-torn-record/1",
      "first-contents-after-a-doubt-in-a-volume-with-a-loss/1",
      "left-out-commit-comes-back-by-a-power-cut-in-the-next-tab/1",
      "log-arrives-alone-after-a-doubt-about-a-deleted-file/1",
      "log-arrives-alone-after-a-doubt-in-a-volume-with-a-loss/1",
      "log-arrives-alone-after-a-doubt-with-nothing-to-see/1",
      "log-arrives-alone-in-a-volume-that-was-empty-again/1",
      "newest-record-unread-after-a-doubt/1",
      "newest-record-unread-before-the-power-goes/1",
      "newest-record-unread-in-a-volume-with-a-loss/1",
      "one-of-three-stays-unreadable/1",
      "one-of-two-alike-comes-back/1",
      "own-block-like-one-in-doubt/1",
    ),
    pointsOf(
      WITH_POWER_CUT,
      "left-out-commit-comes-back-when-its-contents-cannot-be-read/1",
      "missing-contents-cannot-be-read-once/1",
      "newest-record-comes-back-before-a-save/1",
      "newest-record-comes-back-by-a-power-cut-in-the-next-tab/1",
      "newest-record-given-late-and-a-visitor-saves/1",
      "newest-record-given-late-and-a-visitor-writes-nothing/1",
      "newest-record-given-late-to-a-tab-that-is-hidden/1",
      "newest-record-unread-after-a-tab-that-can-read-it/1",
      "newest-record-unread-after-two-programs-ask/1",
      "newest-record-unread-by-a-tab-that-writes-nothing/1",
      "newest-record-unread-when-both-commits-look-alike/1",
      "newest-record-unread-when-only-that-one-confirms/1",
      "newest-record-unread-when-the-log-begins-anew-after-a-seen-loss/1",
      "newest-record-unread-when-the-log-begins-anew/1",
      "older-record-unread-when-only-the-newest-confirms/1",
      "seen-loss-comes-back-after-a-tab-that-can-read-it/1",
      "seen-loss-comes-back-without-its-record/1",
      "seen-loss-comes-back-without-the-newest-record/1",
    ),
    pointsOf(
      SECOND_READ_FAILS,
      "first-contents-after-a-doubt-arrive-alone/1",
      "first-contents-after-a-doubt-that-was-seen/1",
      "log-arrives-alone-after-a-doubt/1",
    ),
    pointsOf(
      { ...WITH_POWER_CUT_OR_HIDDEN, "moved-fault-1": "1" },
      "block-in-doubt-is-used-again-unasked/1",
      "block-in-doubt-is-used-again/1",
    ),
    pointsOf({ ...FIRST_READ_FAILS, "torn-hide": "0" }, "doubt-behind-a-state-that-looks-newer/2"),
    pointsOf(ONE_OF_TWO_READS_FAILS, "doubt-in-two-tabs-and-a-torn-record/2"),
    pointsOf({ ...ONE_OF_TWO_READS_FAILS, "torn-hide": "0" }, "one-of-two-alike-comes-back/2"),
  ),
  earlierTimeUntold(
    2,
    pointsOf(WITH_POWER_CUT, "newest-record-unread-after-a-file-was-deleted/1"),
    pointsOf(SECOND_READ_FAILS, "newest-record-unread-after-a-doubt-and-a-save/1"),
  ),
  earlierTimeUntold(3, pointsOf(WITH_POWER_CUT, "loss-behind-a-change-to-a-file-without-a-name/1")),
  earlierTimeUntold(
    12,
    pointsOf({ ...FIRST_READ_FAILS, "torn-hide": "0" }, "first-of-two-files-stays-unreadable/2"),
  ),
  earlierTimeUntold(
    13,
    pointsOf({ ...FIRST_READ_FAILS, "torn-hide": "0" }, "block-in-doubt-is-used-again/2"),
  ),
  earlierTimeUntold(
    249,
    pointsOf({ ...FIRST_READ_FAILS, "torn-hide": "0" }, "block-in-doubt-is-used-again-unasked/2"),
  ),
  earlierTimeUntold(
    1392,
    pointsOf(
      { ...FIRST_READ_FAILS, "full-long": "4", "torn-twice": "4" },
      "newest-record-unread-when-it-confirms-a-long-commit/2",
    ),
  ),
]

const KNOWN: ReadonlyMap<string, KnownFault> = new Map(
  FAULTS.flatMap((fault) => fault.points.map((point) => [point, fault] as const)),
)
/** The known points of each turn, as `EVENT/STEP`. */
const BY_TURN = Map.groupBy(KNOWN.keys(), (point) => point.split("/", 2).join("/"))
export const turnsWithKnown: readonly string[] = Array.from(BY_TURN.keys())
type IsChosen = (event: string) => boolean
export const knownIn = (turn: string, isChosen: IsChosen = () => true): readonly string[] =>
  (BY_TURN.get(turn) ?? [])
    .map((point) => point.slice(turn.length + 1))
    .filter((point) => isChosen(point.split("/")[0]!))
/** The turns of these cases that have known points at the chosen events, and are not among `turns`. */
export const goneTurns = (
  names: readonly string[],
  turns: ReadonlySet<string>,
  isChosen: IsChosen,
): readonly string[] =>
  turnsWithKnown.filter(
    (turn) =>
      names.includes(turn.split("/")[0]!) && !turns.has(turn) && knownIn(turn, isChosen).length > 0,
  )
export const knownAt = (point: string): KnownFault | undefined => KNOWN.get(point)
export const isKnown = (fault: KnownFault, { violation }: RunReport): boolean =>
  violation?.property === fault.property && fault.isIt(violation.detail, violation.cause)
