/** What the volume says of times, for each kind of change and each way of the clock. */
import { KEPT, OpKind, type Op } from "./model.ts"
import { op, turn } from "./scenario.ts"
import type { Turn } from "./tab.ts"
import { BLOCK } from "./whole-roots.ts"

const DAY_MS = 86_400_000
/** The core lets a clock be behind for between one and two steps of 4.3 s. Then changes only keep their order. */
export const ClockIsBehind = { A_LITTLE_MS: 4_000, SOME_MS: 9_000 } as const

const [FROM, TO] = ["/d", "/e"] as const
const FILE = `${FROM}/a`
const [SECOND_NAME, LAST_NAME] = [`${TO}/a`, `${TO}/b`] as const
/** Not in a short write. */
const LONG = 20 * BLOCK
const sync = op(OpKind.SYNC)
const chmod = op(OpKind.CHMOD, { path: FILE })
const of = (kind: OpKind, part: Partial<Op> = {}): Op => op(kind, { path: LAST_NAME, ...part })

/** A file, both of its directories, a second name, and one that is open all the time. */
const makesFiles: readonly Op[] = [
  op(OpKind.MKDIR, { path: FROM }),
  op(OpKind.MKDIR, { path: TO }),
  op(OpKind.WRITE, { path: FILE, length: BLOCK }),
  op(OpKind.KEEP, { path: FILE }),
  op(OpKind.INSTALL, { path: `${FROM}/program`, length: LONG }),
  op(OpKind.WRITE, { path: `${FROM}/old`, length: BLOCK }),
  op(OpKind.LINK, { path: `${FROM}/old`, to: `${FROM}/second` }),
  op(OpKind.SYMLINK, { path: `${FROM}/link`, length: 100 }),
]
/** Every kind of change. Each file is there already, so that a wrong time isn't hidden by those of a new one. */
const changesAll: readonly Op[] = [
  chmod,
  op(OpKind.LINK, { path: FILE, to: SECOND_NAME }),
  op(OpKind.RENAME, { path: FILE, to: LAST_NAME }),
  op(OpKind.UNLINK, { path: SECOND_NAME }),
  op(OpKind.CHMOD, { path: LAST_NAME }),
  op(OpKind.WRITE, { path: KEPT, length: BLOCK }),
  of(OpKind.WRITE, { length: LONG }),
  of(OpKind.TRUNCATE, { length: 100 }),
  of(OpKind.TRUNCATE),
  of(OpKind.EMPTY),
  // One of the two names of another file goes to this one.
  op(OpKind.RENAME, { path: LAST_NAME, to: `${FROM}/second` }),
  op(OpKind.CHMOD, { path: `${FROM}/old` }),
  op(OpKind.ARRIVE, { path: `${FROM}/program` }),
  op(OpKind.INSTALL, { path: `${FROM}/program`, length: 100 }),
  op(OpKind.RENAME, { path: TO, to: `${FROM}/e` }),
  op(OpKind.RMDIR, { path: `${FROM}/e` }),
  op(OpKind.UNLINK, { path: `${FROM}/link` }),
]
/** The names of files that no change is meant for stay as they are, and so do their times after a mount. */
const looks = turn([op(OpKind.READ, { path: `${FROM}/old` })])
const madeWhenAhead = (ms: number, first: readonly Op[] = makesFiles): Turn =>
  turn(first.concat(sync), { ahead: ms })
const meanwhile = (request: Op): Op => ({ ...request, busy: true })
/** Two of them come while the disk Worker writes, so in one millisecond. */
const emptiesTwice: readonly Op[] = [
  op(OpKind.EMPTY),
  sync,
  op(OpKind.CHMOD),
  sync,
  meanwhile(op(OpKind.EMPTY)),
  meanwhile(op(OpKind.EMPTY)),
  sync,
]
/** Turns of each case. */
export const clockTurns = {
  /** Nobody has put the clock back, so programs see that the second one came later. */
  "empty-file-is-emptied-in-one-millisecond": [turn(emptiesTwice), looks],
  /** Each says when it was made. */
  "times-of-every-change": [turn(makesFiles.concat(changesAll, sync)), looks],
  /** The files are a day newer than the clock. They show what the clock says as soon as they change, and only then. */
  "times-of-every-change-on-an-old-clock": [
    madeWhenAhead(DAY_MS),
    turn([op(OpKind.KEEP, { path: FILE })].concat(changesAll, sync)),
    looks,
  ],
  "new-files-on-an-old-clock": [
    madeWhenAhead(DAY_MS, [op(OpKind.WRITE, { length: BLOCK })]),
    turn(makesFiles.concat(sync)),
    looks,
  ],
  /** Another clock can be a few seconds behind, and a program sees nothing of that. */
  "clock-is-a-little-behind": [
    madeWhenAhead(ClockIsBehind.A_LITTLE_MS),
    turn(changesAll.concat(sync)),
    looks,
  ],
  "clock-is-some-seconds-behind": [
    madeWhenAhead(ClockIsBehind.SOME_MS),
    turn(changesAll.concat(sync)),
    looks,
  ],
} satisfies Record<string, readonly Turn[]>
