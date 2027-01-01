/** What the volume says of times, for each kind of change and each way of the clock. */
import { Engine } from "./device.ts"
import { KEPT, OpKind, type Op } from "./model.ts"
import { type DiskInput, op, scenario, turn } from "./scenario.ts"
import { End, type Turn } from "./tab.ts"
import { BLOCK } from "./whole-roots.ts"

const DAY_MS = 86_400_000
/** The core lets a clock be behind for between one and two steps of 4.3 s. Then changes only keep their order. */
const ClockIsBehind = { A_LITTLE_MS: 4_000, SOME_MS: 9_000 } as const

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
  of(OpKind.WRITE, { at: BLOCK }),
  of(OpKind.WRITE, { length: LONG }),
  of(OpKind.TRUNCATE, { length: 100 }),
  of(OpKind.TRUNCATE),
  of(OpKind.EMPTY),
  // Another file has two names. It gets a third one and loses that again, and then one of the two goes to this file.
  op(OpKind.LINK, { path: `${FROM}/old`, to: `${FROM}/third` }),
  op(OpKind.UNLINK, { path: `${FROM}/third` }),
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
const scene = (...turns: readonly Turn[]) => scenario(Engine.CHROMIUM, ...turns)
/** The open file `/a` loses its name by `loses`, and its contents go later, when it is closed. Then the clock of the tab is put back. */
const closesLate = (loses: Op): DiskInput =>
  scene(
    turn(
      [
        op(OpKind.WRITE, { length: BLOCK }),
        op(OpKind.WRITE, { path: "/b", length: BLOCK }),
        op(OpKind.WRITE, { path: "/c", length: BLOCK }),
        op(OpKind.KEEP),
        loses,
        op(OpKind.REST, { ms: 50 }),
        op(OpKind.KEEP, { path: "/b" }),
        sync,
      ],
      { ahead: DAY_MS, end: End.HIDE },
    ),
    turn([op(OpKind.CHMOD, { path: "/b" }), sync]),
  )
/** An open file without a name is written last of all, and `ends` says how the tab ends. Another one goes on with what is saved. */
const writesUnnamedLast = (ends: readonly Op[], next: Op): DiskInput =>
  scene(
    turn(
      [
        op(OpKind.WRITE, { length: BLOCK }),
        op(OpKind.WRITE, { path: "/b", length: BLOCK }),
        op(OpKind.KEEP),
        op(OpKind.UNLINK),
        sync,
        op(OpKind.REST, { ms: 50 }),
        op(OpKind.WRITE, { path: KEPT, length: BLOCK }),
      ].concat(ends),
      { ahead: DAY_MS },
    ),
    turn([next, sync]),
  )
/** The program opens another file, which closes the one without a name. */
const closes = op(OpKind.KEEP, { path: "/b" })
const changesOther = op(OpKind.CHMOD, { path: "/b" })
const removesOther = op(OpKind.UNLINK, { path: "/b" })
/** `/b` is also `/d/x`, and that name has left memory when `change` comes in the middle of a commit. */
const otherNameIsAway = (change: Op): DiskInput => ({
  ...scene(
    turn([
      op(OpKind.MKDIR, { path: FROM }),
      op(OpKind.WRITE, { path: "/b", length: BLOCK }),
      op(OpKind.WRITE, { path: "/c", length: BLOCK }),
      op(OpKind.LINK, { path: "/b", to: `${FROM}/x` }),
      sync,
      op(OpKind.CHMOD, { path: "/c" }),
      sync,
      op(OpKind.CHMOD, { path: "/b" }),
      sync,
      { ...meanwhile(change), skip: 6 },
      sync,
    ]),
  ),
  isForgetful: true,
})
/** They are among all the other cases by this one name. */
export const clockCases = {
  /** Nobody has put the clock back, so programs see that the second one came later. */
  "empty-file-is-emptied-in-one-millisecond": scene(turn(emptiesTwice), looks),
  /** Each says when it was made. */
  "times-of-every-change": scene(turn(makesFiles.concat(changesAll, sync)), looks),
  /** One that only reads, and an update of the system that finds a user's own file at its path. */
  "calls-that-change-nothing": scene(
    turn(makesFiles.concat(sync)),
    turn([
      op(OpKind.READ, { path: `${FROM}/old` }),
      op(OpKind.INSTALL, { path: `${FROM}/old`, length: 100 }),
    ]),
  ),
  /** The files are a day newer than the clock. They show what the clock says as soon as they change, and only then. */
  "times-of-every-change-on-an-old-clock": scene(
    madeWhenAhead(DAY_MS),
    turn([op(OpKind.KEEP, { path: FILE })].concat(changesAll, sync)),
    looks,
  ),
  "new-files-on-an-old-clock": scene(
    madeWhenAhead(DAY_MS, [op(OpKind.WRITE, { length: BLOCK })]),
    turn(makesFiles.concat(sync)),
    looks,
  ),
  /** Another clock can be a few seconds behind, and a program sees nothing of that. */
  "clock-is-a-little-behind": scene(
    madeWhenAhead(ClockIsBehind.A_LITTLE_MS),
    turn(changesAll.concat(sync)),
    looks,
  ),
  "clock-is-some-seconds-behind": scene(
    madeWhenAhead(ClockIsBehind.SOME_MS),
    turn(changesAll.concat(sync)),
    looks,
  ),
  /** What is left of an open file takes a time when it is closed, and no name shows that one. The next change comes after it. */
  "deleted-file-is-closed-before-the-clock-is-put-back": closesLate(op(OpKind.UNLINK)),
  "replaced-file-is-closed-before-the-clock-is-put-back": closesLate(
    op(OpKind.RENAME, { path: "/c", to: "/a" }),
  ),
  /** The latest time of all is that of an open file without a name, and the tab ends. */
  "deleted-file-has-the-latest-time-when-the-tab-ends": writesUnnamedLast([sync], changesOther),
  /** It is closed before anything is saved, so the disk never hears of that time. */
  "deleted-file-is-closed-before-it-is-saved": writesUnnamedLast([closes, sync], changesOther),
  "deleted-file-is-closed-before-it-is-saved-and-a-name-goes": writesUnnamedLast(
    [closes, sync],
    removesOther,
  ),
  /** It is saved first, and then the disk keeps the time. */
  "deleted-file-is-closed-after-it-was-saved": writesUnnamedLast([sync, closes], changesOther),
  "deleted-file-is-closed-after-it-was-saved-and-a-name-goes": writesUnnamedLast(
    [sync, closes, sync],
    removesOther,
  ),
  /** A call changes a file that has one more name, which only the disk has. Nobody can ask by that one while the disk is busy. */
  "file-loses-a-name-while-the-other-is-on-the-disk": otherNameIsAway(
    op(OpKind.UNLINK, { path: "/b" }),
  ),
  "file-is-replaced-while-its-other-name-is-on-the-disk": otherNameIsAway(
    op(OpKind.RENAME, { path: "/c", to: "/b" }),
  ),
}
