import { Aim, type Target } from "./aims.ts"
import { clockTurns } from "./clock-cases.ts"
import { Engine, FaultKind, IoCall, type CallPoint, type Fault } from "./device.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { AfterFailure, NOTHING_SURVIVES, Survival, type Survivors } from "./medium.ts"
import { KEPT, OpKind, type Op } from "./model.ts"
import { FILLED, op, turn, type DiskInput } from "./scenario.ts"
import { End, type Turn } from "./tab.ts"
import { BLOCK } from "./whole-roots.ts"

/** The names go into a new tree whenever there is time. */
const NEW_TREES: Partial<Turn> = { checkpointAt: 1 }
/** Two commits make a tree, and one more does not. */
const ONE_NEW_TREE: Partial<Turn> = { checkpointAt: BLOCK }

const write = op(OpKind.WRITE, { length: BLOCK })
/** Files with the same bytes. */
const alike = (path: string): Op => op(OpKind.WRITE, { path, length: BLOCK, fill: 1 })
const sync = op(OpKind.SYNC)
const mkdir = op(OpKind.MKDIR, { path: "/d" })
const chmod = op(OpKind.CHMOD)
const rest = op(OpKind.REST, { ms: 60 })
const forgetLoss = op(OpKind.FORGET_LOSS)
const chmodAndSync = (times: number, change = chmod): Op[] =>
  Array.from({ length: times }, () => [change, sync]).flat()
/** The first of them names a new tree in one root record, and the last one in the other. Until then a mount takes the old one. */
const namesTree: readonly Op[] = chmodAndSync(APART + 1)
/** So many that both root records lead to the newest tree, also for another tab. It passes over one that only the newer record names. */
const settlesTrees: readonly Op[] = chmodAndSync(8 * (APART + 1))
const read = op(OpKind.READ)
/** Another tab than the first. */
const SECOND: Partial<Turn> = { tab: 1 }
const HIDDEN: Partial<Turn> = { end: End.HIDE }

/** A tab that comes back flushes once and saves nothing new. After these, nothing that an older commit gave up is held back. */
const comesBackOften: readonly Turn[] = Array.from({ length: APART + 1 }, () => turn([], HIDDEN))

/**
 * A case says what it wants to hit by what a call is about, and not by its number: how many calls come before it changes with
 * every way to save sooner or safer. Where a number is as good it stays: the first change of the file's length, the first root
 * records of a new volume, and how far the disk Worker is when a request comes beside it. For such a request a planted fault shows
 * that it comes at the right step, or the sweep tries it at every one.
 */
const at = (call: IoCall, what: Aim, nth = 0): Target => ({ call, what, nth })
/** The tab ends before the flush of what is named, so nothing says that this is saved. */
const killedAtFlushOf = (what: Aim, nth = 0): Partial<Turn> => ({
  stop: at(IoCall.FLUSH, what, nth),
})
const powerCut = (survivors: Survivors = NOTHING_SURVIVES): Partial<Turn> => ({
  end: End.POWER,
  survivors,
})

/** The power goes, and of what no flush has covered only the newest write of this kind is lost, or arrives. */
const losing = (what: Aim, lengthsLost = 0): Partial<Turn> =>
  powerCut({ kind: Survival.EXCEPT, at: 0, what, lengthsLost })
const bringing = (what: Aim): Partial<Turn> =>
  powerCut({ kind: Survival.ONLY, at: 0, what, lengthsLost: 0 })

const PLAIN_FAULT = {
  kind: FaultKind.BROKEN,
  times: 1,
  bytes: 0,
  block: null,
  survivors: NOTHING_SURVIVES,
  after: AfterFailure.FORGOTTEN,
}
function fault(part: Partial<Omit<Fault, "point"> & CallPoint>): Fault {
  const { call = IoCall.FLUSH, nth = 0, mounting = false, inCommits = false, ...rest } = part
  return { ...PLAIN_FAULT, ...rest, point: { call, nth, mounting, inCommits } }
}
/** The same for a call that is named by what it is about. */
const faultAt = (point: Target, part: Partial<Omit<Fault, "point">> = {}): Fault => ({
  ...PLAIN_FAULT,
  ...part,
  point,
})
const flushFails = (what: Aim, nth = 0): Fault => faultAt(at(IoCall.FLUSH, what, nth))
/** The first piece of the log that the turn writes, or a later one, meets a full disk. */
const refusesLog = (nth = 0, times = 1): Fault =>
  faultAt(at(IoCall.WRITE, Aim.LOG, nth), { kind: FaultKind.FULL, times })
/** Of the first record of this kind only so many bytes arrive. */
const tearsRecord = (what: Aim, bytes: number, part: Partial<Fault> = {}): Fault =>
  faultAt(at(IoCall.WRITE, what), { kind: FaultKind.TORN, bytes, ...part })
const FOREVER = 1_000
/** The first call that is about this once a mount has begun to write the last commit again. */
const whenWrittenAgain = (call: IoCall, what: Aim): Target => ({
  ...at(call, what),
  since: { call: IoCall.WRITE, what: Aim.RECORD_AGAIN },
})
/** The nth root record that the turn writes arrives only in part. */
const tears = (root: number, bytes: number, part: Partial<Fault> = {}): Fault => ({
  ...PLAIN_FAULT,
  kind: FaultKind.TORN,
  ...part,
  bytes,
  point: { root },
})
/** All of a mark, but not all of the record. */
const WITH_MARK = 64
/** The number of the record, but nothing of the mark behind it, and with one word of that. */
const [WITH_NUMBER, WITH_FIRST_OF_MARK] = [36, 40] as const
const cannotRead = (what: Aim, times = 1): Partial<Turn> => ({
  faults: [faultAt(at(IoCall.READ, what), { times })],
})
/** Where the first contents of a new volume go, and the next ones. */
const [FIRST_CONTENTS, NEXT_CONTENTS] = [2, 3] as const
/** The same for the second one of three blocks that come next. */
const SECOND_OF_THREE = NEXT_CONTENTS + 1
/** From this call on the device does not give the block any more. */
const givesNoMore = (point: Target, block: number): Fault =>
  faultAt(point, { times: FOREVER, block })
/** The same from when a mount has begun to write the last commit again. */
const notGivenAgain = (block: number): Fault =>
  givesNoMore(whenWrittenAgain(IoCall.READ, Aim.CONTENTS), block)
/** The block behind that, for the second file of a commit. */
const SECOND_CONTENTS = NEXT_CONTENTS + 1
/** The device does not give this block, in which nothing ever was. The mount has read the empty segment behind the log before that. */
const neverGiven = (block: number): Fault =>
  givesNoMore({ ...at(IoCall.READ, Aim.NOTHING, 1), block }, block)
/** The same, but only the first time. Then the mount can see that the contents are not there. */
const notGivenOnce = (block: number): Fault =>
  faultAt({ ...at(IoCall.READ, Aim.NOTHING, 1), block })
/** Nor when the mount asks a second time. */
const notGivenTwice = (block: number): Fault => ({ ...notGivenOnce(block), times: 2 })
/** Of the last commit only the log arrives. */
const onlyLastLog: Partial<Turn> = {
  ...bringing(Aim.LOG),
  stop: at(IoCall.FLUSH, Aim.LOG, 1),
}
/** `/a` is saved, and then written again. */
const onlyLastLogArrives = turn([write, sync, write, sync], onlyLastLog)
/** The device does not give this block of the last commit, and of the next one only contents arrive. */
const onlyContentsArrive = (block: number): Partial<Turn> => ({
  ...bringing(Aim.CONTENTS),
  stop: at(IoCall.FLUSH, Aim.LOG),
  faults: [notGivenAgain(block)],
})
/** The same when only the log of the next one arrives. */
const onlyLogArrives = (block: number): Partial<Turn> => ({
  ...bringing(Aim.LOG),
  stop: at(IoCall.FLUSH, Aim.LOG),
  faults: [notGivenAgain(block)],
})
/** The device does not give this block of the last commit. From the next new record on each write stops in the middle, and then the power goes. */
const recordIsTorn = (block: number, what: Aim): Partial<Turn> => ({
  ...powerCut({ kind: Survival.ALL, at: 0, lengthsLost: 0 }),
  faults: [notGivenAgain(block), tearsRecord(what, WITH_MARK, { times: FOREVER })],
})
/** `/a` gets a block that the disk does not take. The next tab can still read it. */
const losesItsBlock = (): Turn =>
  turn([other, sync, alike("/a"), sync], { faults: [flushFails(Aim.LOG, 1)] })
/** The file with that block is gone. Once no older commit needs the block, another file gets it with the same bytes, and the disk does not take them. */
const usesBlockAgain = (faults: readonly Fault[] = []): Turn =>
  turn([sync, unlink, sync, ...chmodAndSync(APART, chmodOther), alike("/c"), sync], {
    faults: faults.concat(flushFails(Aim.LOG, 1 + APART)),
  })
/** The same, and the store saves each of these changes by itself, before anybody asks for that. */
const usesBlockAgainUnasked = (faults: readonly Fault[]): Turn =>
  turn(
    [sync, unlink, ...Array.from({ length: APART }, () => [rest, chmodOther]).flat(), rest].concat(
      alike("/c"),
      sync,
    ),
    { faults: faults.concat(flushFails(Aim.LOG, 1 + APART)) },
  )
/** So many reads in a row. Two attempts to write contents again need fewer, three need more. */
const SOME = 8

/** A trace has room for each object only once, so requests that are used twice become two. */
function scenario(engine: Engine, ...turns: readonly Turn[]): DiskInput {
  const everything = { calls: null, faultKinds: null, ends: null }
  const plain = {
    pages: 256,
    filled: 0,
    names: 0,
    isPacked: false,
    isForgetful: false,
    harms: 0,
    loose: 0,
    tabs: 3,
    inTurns: false,
    old: 0,
  }
  return JSON.parse(JSON.stringify({ ...plain, ...everything, engine, turns })) as DiskInput
}
/** The same where free blocks are used again at once. */
const packed = (engine: Engine, ...turns: readonly Turn[]): DiskInput => ({
  ...scenario(engine, ...turns),
  isPacked: true,
})
/** With a folder that every mount empties. */
const withOld = (input: DiskInput): DiskInput => ({ ...input, old: 600, isForgetful: true })
const { CHROMIUM, FIREFOX, WEBKIT } = Engine
/** A tab that has only just opened the volume needs a page of `/a`, and meanwhile a second program goes on. */
const waiting = (beside: readonly Op[]): DiskInput =>
  scenario(CHROMIUM, turn([write, sync]), turn([other, sync, meanwhile(read)], { beside }))
const waitingForMap = (beside: readonly Op[]): DiskInput =>
  scenario(
    CHROMIUM,
    turn([writeMapped, sync]),
    turn([other, sync, meanwhile(readLast)], { beside }),
  )
const ownBlockAfterTwoEnds = (kind: FaultKind): DiskInput =>
  scenario(
    WEBKIT,
    turn([write, sync, other, sync, mkdir, sync], {
      faults: [
        faultAt(at(IoCall.WRITE, Aim.LOG, 1), { kind }),
        faultAt(at(IoCall.WRITE, Aim.LOG, 2), { kind }),
        givesNoMore(at(IoCall.READ, Aim.CONTENTS, 2), NEXT_CONTENTS),
      ],
    }),
    turn([mkdir, sync], powerCut()),
  )
/**
 * The volume tells of an older loss, but the file of that one is gone by now. Only a file that was deleted while a program had it open
 * has blocks that may be missing, so no file with a name lacks anything. `before` that come changes with so many `fsync`s.
 */
const gapOfDeletedFile = (before: readonly Op[], syncs: number): DiskInput =>
  packed(
    FIREFOX,
    turn([other, sync, write, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync], { ...powerCut(), faults: [notGivenAgain(NEXT_CONTENTS)] }),
    turn(
      [sync, unlink, third, sync].concat(
        chmodAndSync(APART + 1, chmodThird),
        before,
        keepOther,
        writeKept,
        unlinkOther,
        sync,
      ),
      { faults: [flushFails(Aim.LOG, 2 + APART + syncs)] },
    ),
    turn([fourth, sync], {
      ...bringing(Aim.LOG),
      stop: at(IoCall.FLUSH, Aim.LOG),
      faults: [faultAt(whenWrittenAgain(IoCall.READ, Aim.CONTENTS), { times: FOREVER })],
    }),
  )
const DAY_MS = 86_400_000
export const EVERY_ONE = 1_000_000

const same = op(OpKind.WRITE, { length: BLOCK, fill: 1 })
/** Another program asks for it as soon as a commit has taken what changed so far. */
const meanwhile = (request: Op): Op => ({ ...request, busy: true })
/** The disk Worker lets others go on so often before that. */
const later = (request: Op, skip: number): Op => ({ ...meanwhile(request), skip })
const other = op(OpKind.WRITE, { path: "/b", length: BLOCK })
/** Once the disk Worker has let others go on so often, one root record says that a doubtful commit counts, and the other does not yet. */
const UNTIL_ONE_CONFIRMS = 10
/** The device does not give a block of the last commit any more. The power goes when just one root record says that this one counts. */
const lastRecordIsLeft = turn([sync], {
  ...powerCut(),
  stop: at(IoCall.WRITE, Aim.PLAIN_RECORD),
  faults: [notGivenAgain(NEXT_CONTENTS)],
})
const onlyOneConfirms: readonly Turn[] = [
  turn([write, sync, write, other, sync], { faults: [flushFails(Aim.LOG, 1)] }),
  lastRecordIsLeft,
]
/** A commit with a loss, a later one, and a person who has seen the loss. Only the newest root record says that. */
const seenByOneRecord: readonly Turn[] = onlyOneConfirms.concat(
  turn([sync, rest, chmod, sync], { stop: at(IoCall.WRITE, Aim.ROOM) }),
  turn([sync, forgetLoss, chmod, sync], {
    ...powerCut(),
    stop: at(IoCall.WRITE, Aim.PLAIN_RECORD),
  }),
)
/** The device doesn't give that record to the next mount, nor later when that one asks again. */
const newestStaysUnread = (place: number): Partial<Turn> => ({
  faults: [givesNoMore(at(IoCall.READ, Aim.NEWEST_RECORD), place)],
})
const confirmingStaysUnread = newestStaysUnread(0)
/** A new owner ends at its first write, and nothing of that arrives. */
const WRITES_NOTHING: Partial<Turn> = { stop: at(IoCall.WRITE, Aim.RECORD_AGAIN), sectors: 0 }
/** Too long for the gaps between other blocks. */
const large = op(OpKind.WRITE, { path: "/b", length: 4 * BLOCK })
const sixteenBlocks = op(OpKind.WRITE, { path: "/b", length: 16 * BLOCK })
const unlink = op(OpKind.UNLINK)
const third = op(OpKind.WRITE, { path: "/c", length: BLOCK })
const chmodThird = op(OpKind.CHMOD, { path: "/c" })
const unlinkThird = op(OpKind.UNLINK, { path: "/c" })
/** More than the file itself has places for. */
const MAPPED_BLOCKS = 20
const writeMapped = op(OpKind.WRITE, { length: MAPPED_BLOCKS * BLOCK })
const readLast = op(OpKind.READ, { at: (MAPPED_BLOCKS - 1) * BLOCK, length: BLOCK })
const cut = op(OpKind.TRUNCATE, { length: BLOCK })
const cutInMap = op(OpKind.TRUNCATE, { length: (MAPPED_BLOCKS >> 1) * BLOCK })
const writeLast = op(OpKind.WRITE, { at: (MAPPED_BLOCKS - 1) * BLOCK, length: BLOCK })
const grow = op(OpKind.TRUNCATE, { length: MAPPED_BLOCKS * BLOCK })
/** Files whose contents are not in the volume. The longer ones come in more than one step. */
const install = op(OpKind.INSTALL, { length: 3 * BLOCK })
const installMapped = op(OpKind.INSTALL, { length: MAPPED_BLOCKS * BLOCK })
const installShorter = op(OpKind.INSTALL, { length: 100 })
/** Each time with the same contents. */
const installSame = op(OpKind.INSTALL, { length: 100, fill: 1 })
const pendMapped = op(OpKind.PEND, { length: MAPPED_BLOCKS * BLOCK })
const pendThird = op(OpKind.PEND, { path: "/c", length: MAPPED_BLOCKS * BLOCK })
const bring = op(OpKind.BRING, { length: MAPPED_BLOCKS * BLOCK })
const bringThird = op(OpKind.BRING, { path: "/c", length: MAPPED_BLOCKS * BLOCK })
const arrive = op(OpKind.ARRIVE)
const empty = op(OpKind.EMPTY)
const cutAll = op(OpKind.TRUNCATE)
/** The rest of its page stays as it was. */
const cutShort = op(OpKind.TRUNCATE, { length: 100 })
const growAgain = op(OpKind.TRUNCATE, { length: 2 * BLOCK })
const writeBehind = op(OpKind.WRITE, { at: 2 * BLOCK, length: BLOCK })
const writeLongBehind = op(OpKind.WRITE, { at: 2 * BLOCK, length: 3 * BLOCK })
/** So long that its pages also go in more than one step. */
const LARGE = { length: 300 * BLOCK }
const pendLarge = op(OpKind.PEND, LARGE)
const bringLarge = op(OpKind.BRING, LARGE)
/**
 * Pages of a cache that a few files fill. With fewer than about 170 it could not have as many free pages as one step of a
 * write asks for.
 */
const SMALL_CACHE = 192
/** More than a quarter of them. */
const CROWD = { length: 60 * BLOCK }
const writeCrowd = op(OpKind.WRITE, CROWD)
/** Whoever asks for that is ended after the first step. */
const begin = (request: Op): Op => ({ ...request, isCutOff: true })
const rename = op(OpKind.RENAME, { path: "/a", to: "/b" })
const link = op(OpKind.LINK, { path: "/b", to: "/a" })
const linkToOther = op(OpKind.LINK, { to: "/b" })
const chmodOther = op(OpKind.CHMOD, { path: "/b" })
const unlinkOther = op(OpKind.UNLINK, { path: "/b" })
/** As many as the store looks for in a row at first. */
const eightBlocks = (path: string): Op => op(OpKind.WRITE, { path, length: 8 * BLOCK })
const inside = { path: "/d/a", length: BLOCK }
const writeInside = op(OpKind.WRITE, inside)
const writeBeside = op(OpKind.WRITE, { path: "/d/b", length: BLOCK })
const unlinkInside = op(OpKind.UNLINK, inside)
const symlink = op(OpKind.SYMLINK, { path: "/l", length: 100 })
const mkdirInside = op(OpKind.MKDIR, { path: "/d/a" })
const threeBlocks = op(OpKind.WRITE, { path: "/b", length: 3 * BLOCK })
const fourth = op(OpKind.WRITE, { path: "/d", length: BLOCK })
const unlinkFourth = op(OpKind.UNLINK, { path: "/d" })
const keepFourth = op(OpKind.KEEP, { path: "/d" })
const keep = op(OpKind.KEEP)
const keepOther = op(OpKind.KEEP, { path: "/b" })
const writeKept = op(OpKind.WRITE, { path: KEPT, length: 2 * BLOCK })
const readKept = op(OpKind.READ, { path: KEPT })
const cutOther = op(OpKind.TRUNCATE, { path: "/b", length: BLOCK + 100 })
/**
 * The disk has the contents of the first commit, but does not take its chunk. Nor does it take what the same save writes next, or
 * that would save the commit after all. Mostly that is the same chunk again. When something else has changed by then, as in
 * `refused-commit-is-written-over`, it is a block that asks whether there is room by now.
 */
const refusedOnce: Partial<Turn> = {
  faults: [refusesLog(0, 2)],
}
const twoBlocks = op(OpKind.WRITE, { length: 2 * BLOCK })
/** After a commit, while the disk Worker writes the first nodes of a tree. */
const whileTreeIsWritten = op(OpKind.WRITE, { length: 2 * BLOCK, busy: true, skip: 4 })
/** The log has all of the commit that is cut off, and the contents of its file are lost. */
const withoutContents: Partial<Turn> = {
  ...killedAtFlushOf(Aim.LOG, 1),
  ...losing(Aim.CONTENTS),
}
/** The other way round, for the first commit of an owner. */
const onlyChunkLost: Partial<Turn> = { ...killedAtFlushOf(Aim.LOG), ...losing(Aim.LOG) }
/** A new owner has its mark on the way before anything else of its first commit. */
const endsAtItsMark: Partial<Turn> = { stop: at(IoCall.WRITE, Aim.MARK) }
/** Two reads at the mount and three before the next writer takes over. Only the newest record stays unreadable. */
const withoutNewest = turn([sync], {
  faults: Array.from({ length: 5 }, (_, nth) => faultAt(at(IoCall.READ, Aim.NEWEST_RECORD, nth))),
})
const leavesOut = turn([other, sync, unlinkOther, same], withoutContents)
const comesAgain = turn([same], onlyChunkLost)
/** The volume tells of a loss, and after that a failed flush puts the last commit in doubt again. */
const doubtBehindALoss: readonly Turn[] = [
  turn([write, sync, write, sync], { faults: [flushFails(Aim.LOG, 1)] }),
  turn([sync], {
    ...powerCut(),
    faults: [notGivenAgain(NEXT_CONTENTS)],
  }),
  turn([sync, third, sync, ...chmodAndSync(APART + 1), third, other, sync], {
    faults: [flushFails(Aim.LOG, 2 + APART)],
  }),
]
/** A block of contents of that last commit. */
const BEHIND_THE_LOSS = FIRST_CONTENTS + 5

/** What a link says is in the log, so these make it long. */
function links(count: number): readonly Op[] {
  return Array.from({ length: count }, (_, index) =>
    op(OpKind.SYMLINK, { path: `/l${index}`, length: BLOCK }),
  )
}
/** Links of this kind take a little more than 4 KiB each of a segment of 1 MiB, so four rounds leave 52 blocks. */
const LINKS_AT_ONCE = 48
const ROUNDS = 4
/** More than that. */
const LINKS_IN_REST = 60
const longLog: readonly Op[] = Array.from({ length: ROUNDS }, () =>
  links(LINKS_AT_ONCE).concat(
    sync,
    links(LINKS_AT_ONCE).map(({ path }) => op(OpKind.UNLINK, { path })),
    sync,
  ),
).flat()

const MANY_FILES = 100
/** One file after the other, far apart in the tree, for several trees. */
const changeEachFile: readonly Op[] = Array.from({ length: 6 }, () => [3, 70, 95, 40, 88, 5])
  .flat()
  .flatMap((number) => [op(OpKind.CHMOD, { path: `/file-${number}` }), sync, rest])

const manyBlocks = (path: string): Op[] =>
  Array.from({ length: 40 }, (_, index) =>
    op(OpKind.WRITE, { path, at: index * 16 * BLOCK, length: 16 * BLOCK }),
  )
/** Contents of so many segments that the file grows once more after the first commit. */
const makesFileGrow: readonly Op[] = manyBlocks("/a").concat(sync, manyBlocks("/b"))
/** So often at once. */
const GROWS = 5
/** Two commits after a new tree is done, both root records lead to it. */
const settle: readonly Op[] = [rest, chmod, sync, rest, chmod, sync]

/** A tab saves a few times, and one of its root records, or several in a row, arrive only in part. */
export interface TornVisit {
  readonly tab: number
  readonly saves: number
  readonly root: number
  readonly times: number
  readonly bytes: number
  readonly kind: FaultKind
}
/** The first tab saves, two visits follow, the first tab comes back and saves, and one that was never there opens what is there then. */
export function tornTwice(firstSaves: number, visits: readonly TornVisit[]): DiskInput {
  const torn = visits.map(({ tab, saves, root, times, bytes, kind }, i) => {
    const path = `/visit-${i}`
    const ops = Array.from({ length: saves }, () => [
      op(OpKind.WRITE, { path, length: BLOCK }),
      sync,
    ]).flat()
    return turn(ops, { ...HIDDEN, tab, faults: [tears(root, bytes, { times, kind })] })
  })
  const first = turn([write, sync].concat(chmodAndSync(firstSaves - 1)), HIDDEN)
  const last = Math.max(...visits.map(({ tab }) => tab)) + 1
  return {
    ...scenario(
      CHROMIUM,
      ...[first].concat(torn, turn([mkdir, sync], HIDDEN), turn([read], { tab: last })),
    ),
    tabs: last + 1,
  }
}

/**
 * Another owner than the first saves a few times, some of its writes are refused, and its root records arrive only in part.
 * It lets go of the volume, comes back, and the same happens to its root records.
 */
export interface RefusedAndTorn {
  readonly saves: number
  /** The first write that is refused, and how many are. */
  readonly nth: number
  readonly times: number
  /** The first root record that is torn, and the first one after the tab was hidden. */
  readonly root: number
  readonly again: number
  /** The names go into a new tree whenever there is time, which the root record has to tell too. */
  readonly hasTrees: boolean
}
export function refusedAndTorn({
  saves,
  nth,
  times,
  root,
  again,
  hasTrees,
}: RefusedAndTorn): DiskInput {
  const refused = fault({ call: IoCall.WRITE, nth, times, kind: FaultKind.FULL })
  const faults = [refused, tears(root, WITH_MARK, { times: FOREVER })]
  const ops = chmodAndSync(saves).concat(other, sync, hasTrees ? [rest, chmod, sync] : [])
  const visit = turn(ops, { ...SECOND, ...HIDDEN, ...(hasTrees ? NEW_TREES : {}), faults })
  const back = turn([mkdir, sync], {
    ...SECOND,
    ...HIDDEN,
    faults: [tears(again, WITH_MARK, { times: FOREVER })],
  })
  return scenario(CHROMIUM, turn([write, sync], HIDDEN), visit, back, turn([read], { tab: 2 }))
}

/** Before each flush the power is cut once, on a disk that can lose the last flushes although they have returned. */
const onLooseDisk = (...faults: readonly Fault[]): DiskInput => ({
  ...scenario(CHROMIUM, turn([write, sync, chmod, sync, chmod, sync], { faults, probes: 1 })),
  loose: APART,
})
/** Overwrite existing files so that creation and the write cannot have the same time in the model. */
export const lossBesideGap: DiskInput = {
  ...scenario(
    CHROMIUM,
    turn([write, other, third, fourth, sync]),
    turn(chmodAndSync(APART).concat(rest, other, sync, rest, third, sync, rest, fourth, sync), {
      probes: 1,
    }),
  ),
  loose: 2,
}
/** The first commit of a volume is on its way. The power cuts before that go on from an empty volume. */
export const discardedNumbers: DiskInput = {
  ...scenario(CHROMIUM, turn([write, sync], { probes: 1, ...killedAtFlushOf(Aim.LOG) })),
  loose: APART,
}
/**
 * The log of the last commit arrives without its contents, so the next tab leaves that commit out and wipes it. Then it saves a new file,
 * and one that was there before.
 */
export const forgottenNumbers: DiskInput = {
  ...scenario(CHROMIUM, onlyLastLogArrives, turn([other, sync, write, sync], { probes: 1 })),
  loose: 3,
}
/**
 * The first commit is left out, and the first one after that is on its way when its tab ends. The last tab saves that again. No root record
 * after that arrives whole, though each says that the commit was saved.
 */
export const savedInPart: DiskInput = {
  ...scenario(
    CHROMIUM,
    turn([write, sync], { ...killedAtFlushOf(Aim.LOG), ...losing(Aim.CONTENTS) }),
    turn([other, sync], killedAtFlushOf(Aim.LOG)),
    turn([sync], { ...HIDDEN, faults: [tears(1, WITH_MARK, { times: FOREVER })], probes: 1 }),
  ),
  loose: APART,
}
/** A new volume, and one whose second root record arrives only in part at first. */
export const newVolume = onLooseDisk()
export const newVolumeTorn = onLooseDisk(tears(1, WITH_MARK))
/** No root record ever arrives whole. The first file is saved with a flush that no power cut can take at the end. */
export const newVolumeWithoutRecord: DiskInput = {
  ...scenario(
    CHROMIUM,
    turn([write, sync].concat(chmodAndSync(APART + 1)), {
      faults: [tears(0, WITH_MARK, { times: FOREVER })],
      probes: 1,
    }),
  ),
  loose: APART,
}

/**
 * A block of the last commit had to be left out, and the first save after that writes over what the commit before has, which no power
 * cut can take any more. Two tabs have saved before, so both root records are old. Before each flush of the last tab the power is cut.
 */
export const leftOutOnLooseDisk: DiskInput = {
  ...scenario(
    FIREFOX,
    turn([write, sync]),
    turn([...chmodAndSync(APART), other, write, sync], { faults: [flushFails(Aim.LOG, APART)] }),
    turn([third, sync], {
      faults: [notGivenAgain(NEXT_CONTENTS)],
      probes: 1,
    }),
  ),
  loose: APART,
}

/** Behind the end of this file the next one begins, far from the start of the volume's own file. */
const FAR_BEHIND = { path: "/b", length: 8 * 256 * BLOCK }
/**
 * The same, but the last commit deletes what is at the end of the volume's file, and nothing is before that any more. So the file gets
 * shorter as soon as it may. For a suite in which that takes less than the store asks for.
 */
export const leftOutAtTheEndOnLooseDisk: DiskInput = {
  ...scenario(
    FIREFOX,
    turn([write, sync, op(OpKind.WRITE, FAR_BEHIND), sync, third, sync, unlinkOther, sync]),
    turn([...chmodAndSync(APART), op(OpKind.UNLINK, { path: "/c" }), fourth, sync], {
      faults: [flushFails(Aim.LOG, APART)],
    }),
    turn([chmod, sync], {
      faults: [faultAt(whenWrittenAgain(IoCall.READ, Aim.CONTENTS), { times: FOREVER })],
      probes: 1,
    }),
  ),
  loose: APART,
}

/**
 * The first tab ends before any flush, so only the system has the first root record. The next one finds it there, and saves
 * enough for a new tree.
 */
export const recordWithoutFlush: DiskInput = {
  ...scenario(
    CHROMIUM,
    turn([write, sync], killedAtFlushOf(Aim.FIRST_RECORD)),
    turn([sync, write, sync, chmod, sync], { ...NEW_TREES, probes: 1 }),
  ),
  loose: APART,
}

/**
 * One commit has the pages that `last` writes. The next one has no contents, but the second root record of a new tree, which
 * says that the one before was saved. Only one flush at a time is not certain.
 */
const losesPagesOf = (last: readonly Op[], first: readonly Op[]): DiskInput => ({
  ...scenario(
    CHROMIUM,
    turn([write, sync]),
    turn(first.concat(sync, chmodAndSync(APART - 1), last, sync, chmodAndSync(1)), {
      ...NEW_TREES,
      probes: 1,
    }),
  ),
  loose: 1,
})
const LONG = { path: "/b", length: MAPPED_BLOCKS * BLOCK }
const comesFromElsewhere = op(OpKind.PEND, LONG)
const bringsSome = begin(op(OpKind.BRING, LONG))
export const pagesToCome = losesPagesOf([bringsSome], [comesFromElsewhere])
export const pagesToComeBesideFile = losesPagesOf([bringsSome, third], [comesFromElsewhere])
/** The last pages, and that these are all. */
export const lastPagesArrive = losesPagesOf(
  [op(OpKind.ARRIVE, LONG)],
  [comesFromElsewhere, op(OpKind.BRING, LONG)],
)
const deletesOpenFile = [third, op(OpKind.KEEP, { path: "/c" }), op(OpKind.UNLINK, { path: "/c" })]
export const pagesWithoutName = losesPagesOf([writeKept], deletesOpenFile)
export const pagesWithoutNameBesideFile = losesPagesOf([writeKept, third], deletesOpenFile)

/**
 * The first tab is killed in a commit that frees some of an old folder. The next one frees the rest, and meanwhile saves
 * enough for a new tree. Before each flush the power is cut once, and any of the last flushes can be lost.
 */
export const oldFolderOnLooseDisk: DiskInput = {
  ...withOld(
    packed(
      CHROMIUM,
      turn([write, sync], { ...killedAtFlushOf(Aim.LOG, 2), probes: 1 }),
      turn([sixteenBlocks, sync, ...chmodAndSync(APART), rest, chmod, sync], {
        ...NEW_TREES,
        probes: 1,
      }),
    ),
  ),
  loose: APART,
}
/** The same first tab. The root record of the second one, which goes on with the folder, arrives only in part. Two more go on after it. */
export const oldFolderWithTornRecord = (loose: number): DiskInput => ({
  ...withOld(
    packed(
      CHROMIUM,
      turn([write, sync], { ...killedAtFlushOf(Aim.LOG, 2), probes: loose }),
      turn([sixteenBlocks, sync, chmod, sync], {
        ...SECOND,
        ...HIDDEN,
        probes: loose,
        faults: [tearsRecord(Aim.MARK, WITH_FIRST_OF_MARK, { kind: FaultKind.TORN_ENDED })],
      }),
      turn([chmod, sync], { ...HIDDEN, probes: loose }),
      turn([read], { tab: 2 }),
    ),
  ),
  loose,
})

/** Pages that have one item in the tree together. */
const STRETCH_BLOCKS = 64
const FAR = { at: 9 * STRETCH_BLOCKS * BLOCK, length: MAPPED_BLOCKS * BLOCK }
const readFar = op(OpKind.READ, FAR)
const readFilled = op(OpKind.READ, { path: FILLED })
/** One more block in each stretch of a large file lies elsewhere. That makes its items so long that the tree has the last ones in another node than the file. */
const farApart: readonly Op[] = Array.from({ length: 10 }, (_, stretch) =>
  op(OpKind.WRITE, { at: (stretch * STRETCH_BLOCKS + 30) * BLOCK, length: BLOCK }),
)
/** Only after a save has begun to write contents. */
const onceSaved = (call: IoCall, what: Aim): Target => ({
  ...at(call, what),
  since: { call: IoCall.WRITE, what: Aim.CONTENTS },
})
/**
 * A tab writes the end of that file again. The open file ends when the tree needs that node for the new places, and then the disk is full
 * for a while. All of the file has left memory when the tab reads what it has written.
 */
export const treeLacksPlaces: DiskInput = {
  ...scenario(
    CHROMIUM,
    turn(manyBlocks("/a").concat(sync, farApart, sync, settlesTrees), NEW_TREES),
    turn([op(OpKind.WRITE, FAR), readFilled, sync, readFilled, readFilled, readFar, sync], {
      ...SECOND,
      faults: [
        faultAt(onceSaved(IoCall.READ, Aim.NODE), { kind: FaultKind.ENDED }),
        faultAt(onceSaved(IoCall.WRITE, Aim.RECORD_AGAIN), { kind: FaultKind.FULL, times: 6 }),
      ],
    }),
    turn([readFar], { tab: 2 }),
  ),
  pages: SMALL_CACHE,
  filled: 176,
  isForgetful: true,
}

/** On a disk that keeps what a flush has saved: of the first root record only two bytes arrive, before anything is saved. */
export const firstRecordCut = scenario(
  CHROMIUM,
  turn([write, sync], { faults: [tears(0, 2, { kind: FaultKind.TORN_ENDED, times: FOREVER })] }),
)

/** Orders of events that were found by reading, each as small as it gets. */
export const cases = {
  /** The power goes in the first commit. All that is left is the first root record, which is whole, and some contents. */
  "first-record-alone": scenario(
    CHROMIUM,
    turn([write, sync], { ...killedAtFlushOf(Aim.LOG), ...bringing(Aim.CONTENTS) }),
    turn([write, sync]),
  ),
  /** The tab goes before the flush of a commit. The next one shows that commit, and has nothing to save. */
  "sync-of-adopted-commit": scenario(
    FIREFOX,
    turn([write, sync, write], killedAtFlushOf(Aim.LOG, 1)),
    turn([sync], powerCut()),
  ),
  /** The same, and the next commit goes behind the one that was never flushed. That one is saved by then, so only the new one is lost. */
  "commit-behind-adopted-commit": scenario(
    FIREFOX,
    turn([write, sync, write], killedAtFlushOf(Aim.LOG, 1)),
    turn([mkdir], onlyChunkLost),
  ),
  /** The flush fails, and the system forgets the bytes. The next mount shows them, and has nothing to save. */
  "sync-after-failed-flush": scenario(
    FIREFOX,
    turn([write, sync, write, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync], powerCut()),
  ),
  /** The same, and the device does not give the contents at once when the next mount writes them again. */
  "commit-written-again-reads-twice": scenario(
    FIREFOX,
    turn([write, sync, write, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync], { ...powerCut(), faults: [faultAt(whenWrittenAgain(IoCall.READ, Aim.CONTENTS))] }),
  ),
  /** It never gives them again. The page has to hear that before the `fsync` answers, and only this block may be missing. */
  "commit-written-again-stays-unreadable": scenario(
    FIREFOX,
    turn([write, sync, write, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync, mkdir, sync], {
      ...powerCut(),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
  ),
  /** The same with the same bytes again, and a tab in between that only looks. The page has to hear when the second one was written. */
  "commit-written-again-stays-unreadable-after-a-look": scenario(
    FIREFOX,
    turn([same, sync, same, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([]),
    turn([sync, mkdir, sync], { ...powerCut(), faults: [notGivenAgain(NEXT_CONTENTS)] }),
  ),
  /**
   * Here nobody can see what the second commit has done: it made a file, deleted it while it was open, and a moment later wrote into it.
   * The read only lets time pass.
   */
  "block-of-a-deleted-file-stays-unreadable-after-a-look": scenario(
    FIREFOX,
    turn([write, sync, other, keepOther, unlinkOther, read, writeKept, sync], {
      faults: [flushFails(Aim.LOG, 1)],
    }),
    turn([]),
    turn([sync, mkdir, sync], { ...powerCut(), faults: [notGivenAgain(NEXT_CONTENTS)] }),
  ),
  /** Only the middle one of three blocks in a row. The two beside it can be read, so they have to be there. */
  "one-of-three-stays-unreadable": scenario(
    FIREFOX,
    turn([write, sync, threeBlocks, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync, mkdir, sync], {
      ...powerCut(),
      faults: [notGivenAgain(SECOND_OF_THREE)],
    }),
  ),
  /** The page has heard of the block, and then another tab can read it and writes it again. From there on it is saved like any other. */
  "block-in-doubt-is-written-again": scenario(
    FIREFOX,
    turn([write, sync, write, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync], {
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
    turn([sync, ...chmodAndSync(5)], powerCut()),
  ),
  /** Another file has the same bytes as the block that may be missing. That one is saved. */
  "block-in-doubt-has-a-twin": scenario(
    FIREFOX,
    turn([alike("/b"), sync, alike("/a"), sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync, mkdir, sync, ...chmodAndSync(5)], {
      ...powerCut(),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
  ),
  /**
   * The first one on the disk of two files in one commit, so a mount writes it again before the other. That one can be read, so it has
   * to be there. A block of an older file is between them, or both would be read at once.
   */
  "first-of-two-files-stays-unreadable": packed(
    FIREFOX,
    turn([eightBlocks("/b"), sync, write, sync, unlinkOther, sync, ...chmodAndSync(APART)]),
    turn([eightBlocks("/b"), eightBlocks("/c"), sync], { faults: [flushFails(Aim.LOG)] }),
    turn([sync, mkdir, sync], { ...powerCut(), faults: [notGivenAgain(FIRST_CONTENTS)] }),
  ),
  /** The block is one of a file that was deleted while a program had it open. No tab can reach that one, but the commit names it. */
  "block-of-a-deleted-file-stays-unreadable": scenario(
    FIREFOX,
    turn([write, sync, keep, writeKept, unlink, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync], { ...powerCut(), faults: [notGivenAgain(NEXT_CONTENTS)] }),
  ),
  /** The page has heard of a block, which another file gets after that. Of the new contents it has heard nothing. */
  "block-in-doubt-is-used-again": packed(
    FIREFOX,
    losesItsBlock(),
    usesBlockAgain([notGivenAgain(NEXT_CONTENTS)]),
    turn([sync, chmodOther, sync], {
      ...powerCut(),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
  ),
  /** The same, and no `fsync` has said that the first file is gone. */
  "block-in-doubt-is-used-again-unasked": packed(
    FIREFOX,
    losesItsBlock(),
    usesBlockAgainUnasked([notGivenAgain(NEXT_CONTENTS)]),
    turn([sync, chmodOther, sync], {
      ...powerCut(),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
  ),
  /**
   * The tab that has told of the block writes the same bytes there for another file, and its file ends before a flush covers them. No
   * `fsync` may say that they are saved, although the page has heard of what was there before.
   */
  "block-in-doubt-is-used-again-by-its-own-tab": packed(
    WEBKIT,
    losesItsBlock(),
    turn([sync, unlink, sync, ...chmodAndSync(APART + 1, chmodOther), alike("/c"), sync], {
      faults: [
        notGivenAgain(NEXT_CONTENTS),
        faultAt(at(IoCall.WRITE, Aim.LOG, 2 + APART), { kind: FaultKind.ENDED_FORGETTING }),
        notGivenAgain(NEXT_CONTENTS),
      ],
    }),
    turn([sync, chmodOther, sync], powerCut()),
  ),
  /** The power has taken the block before that. So the page hears of the new contents too, with a time of their own. */
  "block-that-is-gone-is-used-again": packed(
    FIREFOX,
    losesItsBlock(),
    turn([sync, mkdir, sync], {
      ...powerCut(),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
    usesBlockAgain(),
    turn([sync], {
      ...powerCut(),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
    turn([sync, symlink, sync], powerCut()),
  ),
  /** The tab itself writes the same bytes once more. Of that block the page has heard nothing, so its `fsync` has to fail. */
  "own-block-like-one-in-doubt": scenario(
    WEBKIT,
    turn([other, sync, alike("/a"), sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync, alike("/c"), sync, mkdir, sync], {
      ...powerCut(),
      faults: [
        notGivenAgain(NEXT_CONTENTS),
        faultAt(at(IoCall.WRITE, Aim.LOG), { kind: FaultKind.ENDED_FORGETTING }),
        notGivenAgain(NEXT_CONTENTS + 1),
      ],
    }),
  ),
  /** Two files get the same bytes in one commit, and both blocks may be missing. The next tab can read one of them again. */
  "one-of-two-alike-comes-back": scenario(
    FIREFOX,
    turn([write, sync, alike("/b"), alike("/c"), sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync], {
      faults: [NEXT_CONTENTS, NEXT_CONTENTS + 1].map((block) => notGivenAgain(block)),
    }),
    turn([sync], {
      ...powerCut(),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
  ),
  /**
   * Contents are missing for certain. The file gets new ones, the lost block is used again, and a person dismisses the warning. The next
   * tab finds the record that says so, but no flush has covered it, and the power goes. So the older record tells of the loss again.
   */
  "seen-loss-comes-back-without-its-record": packed(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync, write, sync, ...chmodAndSync(APART), third, sync, forgetLoss, chmod, sync], {
      stop: at(IoCall.FLUSH, Aim.LOG, 1 + APART),
    }),
    turn([sync], { ...powerCut(), ...WRITES_NOTHING }),
    turn([sync, third, sync]),
  ),
  /**
   * The page hears of a loss, somebody dismisses that, and the power goes when one root record says so. The next mount can't read that one.
   * By the older one it tells of the loss again, and so do all after it.
   */
  "seen-loss-comes-back-without-the-newest-record": packed(
    FIREFOX,
    ...seenByOneRecord,
    turn([sync, mkdir, sync], newestStaysUnread(1)),
    turn([sync]),
  ),
  /** A mount in between can read all, and says nothing. */
  "seen-loss-comes-back-after-a-tab-that-can-read-it": packed(
    FIREFOX,
    ...seenByOneRecord,
    turn([sync], WRITES_NOTHING),
    turn([sync, mkdir, sync], newestStaysUnread(1)),
  ),
  /**
   * A block of the last commit had to be left out, and the disk may never have had it. The power goes in the first save after
   * that, and of its writes only the contents arrive, in a block where the commit before has a saved file.
   */
  "first-contents-after-a-doubt-arrive-alone": scenario(
    FIREFOX,
    turn([write, sync, write, other, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([third, sync], onlyContentsArrive(SECOND_CONTENTS)),
  ),
  /**
   * Two tabs in a row have to leave out the same block. An `fsync` of the first one covers the other file of that commit, and nothing but
   * the root records says so. The next record stops in the middle, and the power goes.
   */
  "doubt-in-two-tabs-and-a-torn-record": scenario(
    FIREFOX,
    turn([write, sync, write, other, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync], {
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
    turn([third, sync], recordIsTorn(NEXT_CONTENTS, Aim.MARK)),
  ),
  /**
   * The same in a volume that tells of an older loss. The page has seen it before the second tab saves anything, so its record is due
   * at once.
   */
  "doubt-in-two-tabs-and-a-torn-record-of-a-seen-loss": packed(
    FIREFOX,
    ...doubtBehindALoss,
    turn([sync], {
      faults: [notGivenAgain(BEHIND_THE_LOSS)],
    }),
    turn([forgetLoss, fourth, sync], recordIsTorn(BEHIND_THE_LOSS, Aim.LOSS)),
  ),
  /** The same when a person has read that changes may be missing, and the page has nothing to say any more. */
  "first-contents-after-a-doubt-that-was-seen": scenario(
    FIREFOX,
    turn([write, sync, write, other, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([rest, forgetLoss, rest, third, sync], onlyContentsArrive(SECOND_CONTENTS)),
  ),
  /** The same in a volume that tells of an older loss already, so the page hears nothing new. */
  "first-contents-after-a-doubt-in-a-volume-with-a-loss": packed(
    FIREFOX,
    ...doubtBehindALoss,
    turn([fourth, sync], onlyContentsArrive(BEHIND_THE_LOSS)),
  ),
  /** Only the log arrives of the commit after a doubt. The gap behind the doubtful commit has the time that the page has heard. */
  "log-arrives-alone-after-a-doubt": scenario(
    FIREFOX,
    turn([write, sync, write, other, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([third, sync], onlyLogArrives(NEXT_CONTENTS)),
  ),
  /**
   * The volume tells of an older loss already when a block of the last commit has to be left out. Of the commit after that only the log
   * arrives, so the next mount finds a gap behind the doubtful commit. It tells of the newest gap only, with the time before that commit.
   */
  "log-arrives-alone-after-a-doubt-in-a-volume-with-a-loss": packed(
    FIREFOX,
    ...doubtBehindALoss,
    turn([fourth, sync], onlyLogArrives(BEHIND_THE_LOSS)),
  ),
  /**
   * The same, and nothing of the last commit can be seen: its file was deleted while a program wrote to it. So no later change says that
   * the time is wrong, and several states look like the one that is left.
   */
  "log-arrives-alone-after-a-doubt-with-nothing-to-see": packed(
    FIREFOX,
    ...doubtBehindALoss,
    turn([fourth, keepFourth, writeKept, unlinkFourth, sync], onlyLogArrives(BEHIND_THE_LOSS)),
  ),
  "log-arrives-alone-after-a-doubt-about-a-deleted-file": gapOfDeletedFile([], 0),
  /** Once all files were gone, so what is left looks as the new volume did. That time is long over, and no mount may name it. */
  "log-arrives-alone-in-a-volume-that-was-empty-again": gapOfDeletedFile(
    [unlinkThird, unlinkOther, sync, other, sync],
    2,
  ),
  /**
   * A block of the last commit had to be left out, the page has heard that, and an `fsync` has answered 0. After a power cut the next
   * mount can't read the newest root record. The other file of that commit is whole, and has to stay.
   */
  "newest-record-unread-after-a-doubt": scenario(
    FIREFOX,
    turn([write, sync, write, other, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([sync], {
      ...powerCut(),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
    withoutNewest,
  ),
  /**
   * The same when the first save after the doubt is on its way, and only contents of it arrive. They are where the commit before has a
   * saved file. An older commit has written that one, so no mount looks at it.
   */
  "newest-record-unread-after-a-doubt-and-a-save": scenario(
    FIREFOX,
    turn([write, sync, chmod, sync, write, other, sync], { faults: [flushFails(Aim.LOG, 2)] }),
    turn([third, sync], onlyContentsArrive(SECOND_CONTENTS)),
    withoutNewest,
  ),
  /**
   * The power goes before both root records say that the doubtful commit counts, and so before any `fsync` has answered 0. The next
   * mount can't read the one that does. It goes back to the commit before, and the page has to hear since when changes are missing.
   */
  "newest-record-unread-when-only-that-one-confirms": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync, mkdir, sync], confirmingStaysUnread),
  ),
  /** A mount in between can read all, and the page hears of the commit itself. That is another time than when the next one goes back. */
  "newest-record-unread-after-a-tab-that-can-read-it": scenario(
    FIREFOX,
    turn([write, sync, write, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    lastRecordIsLeft,
    turn([sync], WRITES_NOTHING),
    turn([sync, mkdir, sync], confirmingStaysUnread),
  ),
  /** The last change that is left has deleted a file, so no file tells when that was. */
  "newest-record-unread-after-a-file-was-deleted": scenario(
    FIREFOX,
    turn([write, other, unlinkOther, sync, rest, write, sync], {
      faults: [flushFails(Aim.LOG, 1)],
    }),
    lastRecordIsLeft,
    turn([sync, mkdir, sync], confirmingStaysUnread),
  ),
  /**
   * The commit that is left out has only made a file and deleted it while it was open. So the one before looks the same. The clock is
   * behind by then, so the next change gets a time from before that commit.
   */
  "newest-record-unread-when-both-commits-look-alike": scenario(
    FIREFOX,
    turn([write, sync, other, keepOther, unlinkOther, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    lastRecordIsLeft,
    turn([sync, mkdir, sync], { ...confirmingStaysUnread, ahead: -DAY_MS }),
  ),
  /** The older one of the two records tells of a loss from before. */
  "newest-record-unread-in-a-volume-with-a-loss": packed(
    FIREFOX,
    ...doubtBehindALoss,
    turn([sync], {
      ...powerCut(),
      stop: at(IoCall.WRITE, Aim.PLAIN_RECORD),
      faults: [notGivenAgain(BEHIND_THE_LOSS)],
    }),
    turn([sync, mkdir, sync], cannotRead(Aim.NEWEST_RECORD)),
  ),
  /**
   * The file that the first tab makes and deletes is never saved. So the next tab finds what is, and that looks as if it were newer.
   * Its own commit is in doubt later, and the page has to hear when the saved state was made.
   */
  "doubt-behind-a-state-that-looks-newer": scenario(
    FIREFOX,
    turn([write, sync, rest, other, keepOther, unlinkOther], {
      stop: at(IoCall.WRITE, Aim.CONTENTS, 1),
      sectors: 0,
    }),
    turn([sync, rest, third, sync], { faults: [flushFails(Aim.LOG)] }),
    turn([sync, mkdir, sync], { ...powerCut(), faults: [notGivenAgain(NEXT_CONTENTS)] }),
  ),
  /** The last change that is left was made to a file that has no name any more. So only that file can say when. */
  "loss-behind-a-change-to-a-file-without-a-name": scenario(
    FIREFOX,
    turn([other, keepOther, unlinkOther, writeKept, sync, rest, write, sync], {
      faults: [flushFails(Aim.LOG, 1)],
    }),
    turn([sync], {
      ...powerCut(),
      stop: at(IoCall.WRITE, Aim.PLAIN_RECORD),
      faults: [notGivenAgain(SECOND_OF_THREE)],
    }),
    turn([sync, mkdir, sync]),
  ),
  /** The commit that is left out goes on in the next segment of the log. */
  "newest-record-unread-when-it-confirms-a-long-commit": scenario(
    FIREFOX,
    turn(longLog),
    turn([other, sync, ...links(LINKS_IN_REST), unlinkOther, same, sync], {
      faults: [flushFails(Aim.LOG, 1)],
    }),
    lastRecordIsLeft,
    turn([sync, mkdir, sync], newestStaysUnread(1)),
  ),
  /** The same, but the device gives that record again before the mount has saved anything. Then a new mount may go by it. */
  "newest-record-comes-back-before-a-save": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync, mkdir, sync], cannotRead(Aim.NEWEST_RECORD)),
    turn([sync, mkdir, sync]),
  ),
  /** The mount can read that one, but not the other. So the commit counts, and only its block is missing. */
  "older-record-unread-when-only-the-newest-confirms": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync, mkdir, sync], cannotRead(Aim.OLDER_RECORD)),
  ),
  /**
   * The tab ends before it has written anything. So the disk still has the commit and the record, and when the next mount can read them,
   * the commit counts again.
   */
  "newest-record-unread-by-a-tab-that-writes-nothing": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync], { ...cannotRead(Aim.NEWEST_RECORD), ...WRITES_NOTHING }),
    turn([sync, mkdir, sync]),
  ),
  /** The same, and the power goes too. */
  "newest-record-unread-before-the-power-goes": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync], { ...powerCut(), ...cannotRead(Aim.NEWEST_RECORD), ...WRITES_NOTHING }),
    turn([sync, mkdir, sync]),
  ),
  /**
   * After the loss the log begins anew, with higher numbers. The newest record leads there, and the first commit does not arrive. Without
   * that record a mount finds the same commit by its old number, and leaves nothing out.
   */
  "newest-record-unread-when-the-log-begins-anew": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync, third, sync], { stop: at(IoCall.WRITE, Aim.LOG), sectors: 0 }),
    turn([sync, mkdir, sync], cannotRead(Aim.NEWEST_RECORD)),
  ),
  /** That record also says that somebody has seen the loss. The older one tells of it again. */
  "newest-record-unread-when-the-log-begins-anew-after-a-seen-loss": scenario(
    FIREFOX,
    turn([write, sync, rest, write, other, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    lastRecordIsLeft,
    turn([sync, forgetLoss, third, sync], {
      ...powerCut({ kind: Survival.ALL, at: 0, lengthsLost: 0 }),
      stop: at(IoCall.WRITE, Aim.LOG),
      sectors: 0,
    }),
    turn([sync, mkdir, sync], cannotRead(Aim.NEWEST_RECORD)),
  ),
  /**
   * The device gives that record only when the mount has already gone by the other one. The tab is hidden before it writes anything. When
   * it comes back, the file still shows the commit that this tab has left out, and its first save ends it.
   */
  "newest-record-given-late-to-a-tab-that-is-hidden": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([], { ...cannotRead(Aim.NEWEST_RECORD), ...HIDDEN }),
    turn([third, sync]),
  ),
  /** The same, and another tab opens the volume meanwhile. It can read all, and writes nothing. */
  "newest-record-given-late-and-a-visitor-writes-nothing": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([], { ...cannotRead(Aim.NEWEST_RECORD), ...HIDDEN }),
    turn([sync], { ...SECOND, ...WRITES_NOTHING }),
    turn([third, sync]),
  ),
  /** Here an `fsync` of the visitor answers 0 for that commit, and nothing else changes. The first tab must not go on without it. */
  "newest-record-given-late-and-a-visitor-saves": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([], { ...cannotRead(Aim.NEWEST_RECORD), ...HIDDEN }),
    turn([sync], SECOND),
    turn([third, sync]),
  ),
  /**
   * The tab has written its own record over the one that it can't read, but no flush has covered that. The power goes in the next tab, so
   * the record from before is back. The page hears the same time again.
   */
  "newest-record-comes-back-by-a-power-cut-in-the-next-tab": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync], { ...confirmingStaysUnread, stop: at(IoCall.FLUSH, Aim.MARK) }),
    turn([sync], { ...powerCut(), stop: at(IoCall.FLUSH, Aim.RECORD_AGAIN) }),
  ),
  /** Here the tab has only wiped the commit that it leaves out, and that is taken back too. So the commit counts again. */
  "left-out-commit-comes-back-by-a-power-cut-in-the-next-tab": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync], { ...confirmingStaysUnread, stop: at(IoCall.FLUSH, Aim.RECORD_AGAIN) }),
    turn([sync], { ...powerCut(), stop: at(IoCall.FLUSH, Aim.RECORD_AGAIN) }),
  ),
  /**
   * A mount tells that contents of the last commit are missing, and ends before it has written that down. For a moment the next one can't
   * read the block that this commit lacks, so it can't know that. No `fsync` may answer 0 there, and the mount after it has to tell.
   */
  "missing-contents-cannot-be-read-once": scenario(
    FIREFOX,
    turn([write, sync, write, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    lastRecordIsLeft,
    turn([sync], WRITES_NOTHING),
    turn([sync, mkdir, sync], { faults: [notGivenTwice(NEXT_CONTENTS)] }),
    turn([sync]),
  ),
  /**
   * Here the tab has written its own record, and is stopped before it wipes the commit. For a moment the next one can't read the block that
   * this commit lacks, so it goes by it again. The power takes the new record back, and the page hears the same time again.
   */
  "left-out-commit-comes-back-when-its-contents-cannot-be-read": scenario(
    FIREFOX,
    ...onlyOneConfirms,
    turn([sync], { ...confirmingStaysUnread, stop: at(IoCall.FLUSH, Aim.MARK) }),
    turn([sync], {
      ...powerCut(),
      stop: at(IoCall.WRITE, Aim.RECORD_AGAIN),
      // Read together with the block behind it, which is there.
      faults: [faultAt({ ...at(IoCall.READ, Aim.CONTENTS), block: NEXT_CONTENTS }, { times: 2 })],
    }),
  ),
  /**
   * Again just one record says that the last commit counts, and a second program asks for an `fsync` while the first one waits for the
   * other. Nobody has changed anything since, but the kernel may answer by itself only when both records say it.
   */
  "newest-record-unread-after-two-programs-ask": scenario(
    FIREFOX,
    turn([write, sync, write, other, sync], { faults: [flushFails(Aim.LOG, 1)] }),
    turn([rest, sync, later(sync, UNTIL_ONE_CONFIRMS)], {
      ...powerCut(),
      stop: at(IoCall.WRITE, Aim.PLAIN_RECORD),
      faults: [notGivenAgain(NEXT_CONTENTS)],
    }),
    turn([], cannotRead(Aim.NEWEST_RECORD)),
  ),
  /** The device does not give a saved block, and later the file ends so often that the mount is over. Then an `fsync` fails for that. */
  "unread-block-before-the-file-ends-for-good": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([sync, other, sync], {
      faults: [
        notGivenAgain(FIRST_CONTENTS),
        faultAt(at(IoCall.WRITE, Aim.CONTENTS), { kind: FaultKind.ENDED, times: SOME }),
      ],
    }),
  ),
  /** The file ends, and when it is opened again, it does not give what an `fsync` has saved. That is on the disk, so nobody hears of it. */
  "saved-block-stays-unreadable": scenario(
    FIREFOX,
    turn([write, sync, mkdir, sync, chmod, sync], {
      ...powerCut(),
      faults: [
        faultAt(at(IoCall.WRITE, Aim.LOG, 1), { kind: FaultKind.ENDED }),
        givesNoMore(at(IoCall.READ, Aim.CONTENTS), FIRST_CONTENTS),
      ],
    }),
  ),
  /** The same when the disk had no room before that. Later saves have made up for it, so it excuses nothing any more. */
  "saved-block-stays-unreadable-after-a-full-disk": scenario(
    FIREFOX,
    turn([write, sync, sync, chmod, sync, mkdir, sync, chmod, sync], {
      ...powerCut(),
      faults: [
        refusesLog(0, 2),
        faultAt(at(IoCall.WRITE, Aim.LOG, 3), { kind: FaultKind.ENDED }),
        givesNoMore(at(IoCall.READ, Aim.CONTENTS), FIRST_CONTENTS),
      ],
    }),
  ),
  /**
   * The same with contents that no flush has covered and no commit names yet. As long as they are missing, no `fsync` of this tab
   * can answer 0. The next tab does not know them.
   */
  "own-block-stays-unreadable": scenario(
    WEBKIT,
    turn([write, sync, other, sync, mkdir, sync], {
      faults: [
        faultAt(at(IoCall.WRITE, Aim.LOG, 1), { kind: FaultKind.ENDED_FORGETTING }),
        givesNoMore(at(IoCall.READ, Aim.CONTENTS), NEXT_CONTENTS),
      ],
    }),
    turn([mkdir, sync], powerCut()),
  ),
  /**
   * The file ends twice. The first time the store writes the commit before once more, and the device still gives the new contents. That
   * commit does not name them. So when they are missing after the second time, an `fsync` still has to fail.
   */
  "own-block-stays-unreadable-after-the-log-came-again": ownBlockAfterTwoEnds(FaultKind.ENDED),
  "own-block-is-forgotten-after-the-log-came-again": ownBlockAfterTwoEnds(
    FaultKind.ENDED_FORGETTING,
  ),
  /** With its commit, whose flush did not return. The next tab finds that commit, and so its page hears of the block. */
  "own-commit-stays-unreadable": scenario(
    WEBKIT,
    turn([write, sync, other, sync, mkdir, sync], {
      faults: [
        faultAt(at(IoCall.FLUSH, Aim.LOG, 1), { kind: FaultKind.ENDED_FORGETTING }),
        givesNoMore(at(IoCall.READ, Aim.CONTENTS), NEXT_CONTENTS),
      ],
    }),
    turn([sync], {
      ...powerCut(),
      // One for the mount, and one from there on.
      faults: [at(IoCall.READ, Aim.CONTENTS), whenWrittenAgain(IoCall.READ, Aim.CONTENTS)].map(
        (point) => givesNoMore(point, NEXT_CONTENTS),
      ),
    }),
  ),
  /** The device gives it after a while. The store has tried by itself, and an `fsync` answers 0 again. */
  "own-block-comes-back": scenario(
    WEBKIT,
    turn([write, sync, other, sync, rest, rest, rest, mkdir, sync], {
      ...powerCut(),
      faults: [
        faultAt(at(IoCall.WRITE, Aim.LOG, 1), { kind: FaultKind.ENDED_FORGETTING }),
        faultAt(at(IoCall.READ, Aim.CONTENTS), { times: SOME, block: NEXT_CONTENTS }),
      ],
    }),
  ),
  /** The same, counted for a code whose first commit is also its first flush. */
  "sync-after-failed-second-flush": scenario(
    FIREFOX,
    turn([write, sync, write, sync], { faults: [flushFails(Aim.LOG)] }),
    turn([sync], powerCut()),
  ),
  /** The file has grown, and the machine stops when it has a new commit, but not the new length. */
  "length-is-lost": scenario(
    FIREFOX,
    turn(makesFileGrow, { ...killedAtFlushOf(Aim.LOG, 1), ...losing(Aim.CONTENTS, GROWS) }),
    turn([write, sync]),
  ),
  /** A new root record is not saved, and the next owner takes blocks that only the one before it needs. */
  "root-forgotten-by-failed-flush": scenario(
    FIREFOX,
    turn([write, sync].concat(settle), NEW_TREES),
    turn([mkdir, sync, rest, chmod, sync], { ...NEW_TREES, faults: [flushFails(Aim.TREE_RECORD)] }),
    turn([large], { ...killedAtFlushOf(Aim.LOG), ...losing(Aim.PLAIN_RECORD) }),
  ),
  /** The record of a new tree arrives, but its write reports an error. */
  "root-write-fails-late": scenario(
    FIREFOX,
    turn([write, sync].concat(settle), NEW_TREES),
    turn([rest, mkdir, sync, rest, chmod, sync], {
      ...NEW_TREES,
      faults: [faultAt(at(IoCall.WRITE, Aim.TREE_RECORD), { kind: FaultKind.LATE })],
    }),
  ),
  /** A rejected commit stays in the log. The next one is lost, but wrote the same bytes to the same block. */
  "rejected-commit-comes-back": scenario(FIREFOX, leavesOut, comesAgain),
  /** The next mount cannot read their block at first, and goes by that commit. Later the numbers of its files are free again. */
  "rejected-commit-cannot-be-read-once": scenario(
    FIREFOX,
    leavesOut,
    turn([sync], { ...WRITES_NOTHING, faults: [notGivenOnce(NEXT_CONTENTS)] }),
    turn([sync, mkdir, sync]),
  ),
  /** The same with a commit of two chunks, one at the end of a segment and one in the next. */
  "rejected-long-commit-comes-back": scenario(
    FIREFOX,
    turn(longLog),
    turn([other, sync, ...links(LINKS_IN_REST), unlinkOther, same], withoutContents),
    comesAgain,
  ),
  /**
   * A commit goes on in the next segment of the log, and after it room is set aside. That is in the log's own segments, but not
   * in the one that is full.
   */
  "log-goes-on-before-room-is-set-aside": scenario(
    CHROMIUM,
    turn(longLog.concat(links(LINKS_IN_REST), sync, rest)),
    turn([read]),
  ),
  /** The machine stops when the rejected commit is wiped, but that is not flushed. */
  "wipe-is-lost": scenario(
    FIREFOX,
    leavesOut,
    turn([sync], { ...killedAtFlushOf(Aim.WIPE), ...powerCut() }),
    comesAgain,
  ),
  /** The tab goes there. The next mount finds nothing to reject. */
  "wipe-is-not-flushed": scenario(
    FIREFOX,
    leavesOut,
    turn([sync], killedAtFlushOf(Aim.WIPE)),
    comesAgain,
  ),
  /** The flush after the wipe fails, and the system forgets the zeros. The next mount reads them, the disk has the commit. */
  "wipe-is-forgotten": scenario(
    FIREFOX,
    leavesOut,
    turn([sync], { faults: [flushFails(Aim.WIPE)] }),
    comesAgain,
  ),
  /** The flush of a new tree fails, and the system forgets it. Where that looks like a file that ended, the tree counts. */
  "tree-forgotten-by-failed-flush": scenario(
    CHROMIUM,
    turn([write, sync, rest, ...namesTree], {
      ...NEW_TREES,
      ...powerCut(),
      faults: [flushFails(Aim.NODE)],
    }),
  ),
  /** The log takes no more, then a flush fails. Contents that were written before both are never written again. */
  "contents-forgotten-by-failed-flush": scenario(
    CHROMIUM,
    turn([write, sync, write, sync], {
      ...powerCut(),
      faults: [faultAt(at(IoCall.WRITE, Aim.LOG, 1)), flushFails(Aim.LOG, 1)],
    }),
  ),
  /** The file ends after the contents of a commit and before its chunk. The next flush does not cover them. */
  "ends-between-contents-and-log": scenario(
    WEBKIT,
    turn([write, sync], {
      ...powerCut(),
      faults: [faultAt(at(IoCall.WRITE, Aim.LOG), { kind: FaultKind.ENDED_FORGETTING })],
    }),
    turn([read]),
  ),
  /** The disk takes no flush any more. */
  "disk-stays-broken": scenario(
    CHROMIUM,
    turn([write, sync], { faults: [faultAt(at(IoCall.FLUSH, Aim.LOG), { times: FOREVER })] }),
  ),
  /** One place of the disk cannot be read any more. */
  "sector-stays-unreadable": scenario(
    CHROMIUM,
    turn([write, sync, chmod, sync]),
    turn([read, rest, chmod, sync], {
      faults: [faultAt(at(IoCall.READ, Aim.CONTENTS), { times: FOREVER, block: FIRST_CONTENTS })],
    }),
  ),
  /** The file ends just when a new owner writes its mark. */
  "file-ends-at-the-mark": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([write, sync], {
      faults: [faultAt(at(IoCall.WRITE, Aim.MARK), { kind: FaultKind.ENDED })],
    }),
  ),
  /** A new owner has begun a tree and saved nothing yet. Its tab is hidden, and comes back. */
  "given-away-before-the-first-commit": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([rest], { ...NEW_TREES, ...HIDDEN }),
    turn([write, sync], NEW_TREES),
  ),
  /** A new tree waits for its root record. The file ends, and once more while the last record is written again. */
  "file-ends-twice-before-a-new-root": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([rest, write, sync, rest, write, sync], {
      ...NEW_TREES,
      faults: [
        faultAt(at(IoCall.FLUSH, Aim.NODE), { kind: FaultKind.ENDED }),
        faultAt(
          { ...at(IoCall.WRITE, Aim.RECORD_AGAIN), since: { call: IoCall.FLUSH, what: Aim.NODE } },
          { kind: FaultKind.ENDED },
        ),
      ],
    }),
  ),
  /** The file is opened again after the tab was hidden, and ends at once. */
  "file-ends-as-it-is-taken-back": scenario(
    FIREFOX,
    turn([write, sync], HIDDEN),
    turn([rest, chmod, sync], {
      faults: [faultAt(at(IoCall.READ, Aim.NEWEST_RECORD), { kind: FaultKind.ENDED })],
    }),
  ),
  /**
   * A tab has written a new tree, and the newest root record leads there, but not the older one yet. The tab is hidden.
   * Another one opens the volume, passes over that tree, changes nothing, and writes a tree of its own there. The first
   * comes back and goes on.
   */
  "visitor-writes-over-a-new-tree": scenario(
    FIREFOX,
    turn([write, sync, mkdir, sync]),
    turn([write, sync, rest, ...namesTree, chmod, sync], { ...NEW_TREES, ...HIDDEN }),
    turn([rest], { ...NEW_TREES, ...SECOND }),
    turn([rest, ...namesTree], NEW_TREES),
    turn([read]),
  ),
  /**
   * One place has a new root record, which leads to a tree. The next mount cannot read it, and goes on with the older one. That
   * loses nothing: as soon as both places have a record, and the disk keeps the order of its flushes, each of the two alone leads to
   * all that was saved. A mount that took the volume for a new one would lose it all.
   */
  "newest-root-record-cannot-be-read": scenario(
    FIREFOX,
    turn([write, sync, mkdir, sync, rest, chmod, sync], ONE_NEW_TREE),
    turn([large, sync], cannotRead(Aim.NEWEST_RECORD)),
    turn([read]),
  ),
  /**
   * Neither of the two, so the mount ends and leaves everything as it is. The rest of the file can be read, and must not be taken for
   * one that has lost its records.
   */
  "no-root-record-can-be-read": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([other, sync], cannotRead(Aim.NEWEST_RECORD, 2)),
    turn([read]),
  ),
  /** The older one alone. The mount goes on with the newest, as if there were no other. */
  "older-root-record-cannot-be-read": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([other, sync], cannotRead(Aim.OLDER_RECORD)),
    turn([read]),
  ),
  /**
   * A mount finds both records, and cannot read one of them when it looks again. So the new owner writes its mark there as a whole
   * block. Then the file ends, and the tab has to find that record as it wrote it, or it takes the volume for somebody else's.
   */
  "root-record-is-written-as-a-block": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([other, sync, mkdir, sync], {
      faults: [
        faultAt(at(IoCall.READ, Aim.OLDER_RECORD, 1)),
        faultAt(at(IoCall.WRITE, Aim.LOG), { kind: FaultKind.ENDED }),
      ],
      hits: [at(IoCall.WRITE, Aim.MARK)],
    }),
    turn([read]),
  ),
  /**
   * The mount never gets the older record. The device gives it right before the new owner writes its mark over it, and that write throws
   * although all of it has arrived. The next save finds the mark there, and must not take it for a record of somebody else.
   */
  "own-record-arrives-late-over-one-that-cannot-be-read": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([other, sync, mkdir, sync], {
      faults: [
        faultAt(at(IoCall.READ, Aim.OLDER_RECORD)),
        faultAt(at(IoCall.READ, Aim.OLDER_RECORD, 1)),
        faultAt(at(IoCall.WRITE, Aim.MARK), { kind: FaultKind.LATE }),
      ],
    }),
    turn([read]),
  ),
  /**
   * The first block of the log, also when it is read alone. The log seems to end where it begins, and the mount must not believe that:
   * it ends, and leaves everything as it is.
   */
  "log-cannot-be-read": scenario(
    FIREFOX,
    turn([write, sync, other, sync]),
    turn([mkdir, sync], cannotRead(Aim.LOG, 2)),
    turn([read]),
  ),
  /** What the last commit wrote seems not to have arrived. */
  "last-contents-cannot-be-read": scenario(
    FIREFOX,
    turn([write, sync, other, sync]),
    turn([mkdir, sync], cannotRead(Aim.CONTENTS)),
    turn([read]),
  ),
  /**
   * A power cut keeps the log of the last commit, and not its contents. The device refuses their block from then on. So a mount goes by
   * that commit, and the page hears of it, although an older `fsync` has saved that file.
   */
  "contents-that-never-came-cannot-be-read": scenario(
    FIREFOX,
    onlyLastLogArrives,
    turn([sync, other, sync], { faults: [neverGiven(NEXT_CONTENTS)] }),
    turn([sync, mkdir, sync]),
  ),
  /** The file has a second name, and both lack the same page. */
  "contents-that-never-came-in-a-file-with-two-names": scenario(
    FIREFOX,
    turn([write, linkToOther, sync, write, sync], onlyLastLog),
    turn([sync], { faults: [neverGiven(NEXT_CONTENTS)] }),
  ),
  /** The device refuses a root record too. Then the page hears with the mount already that changes may be missing, and not again. */
  "contents-that-never-came-and-a-record-cannot-be-read": scenario(
    FIREFOX,
    onlyLastLogArrives,
    turn([sync, other, sync], {
      faults: [neverGiven(NEXT_CONTENTS), faultAt(at(IoCall.READ, Aim.NEWEST_RECORD))],
    }),
    turn([sync, mkdir, sync]),
  ),
  /** The device refuses both, and all is there. The mount can't know that, so it tells the time from before that commit too. */
  "saved-contents-and-a-record-cannot-be-read": scenario(
    FIREFOX,
    turn([write, sync, other, sync]),
    turn([sync, third, sync], {
      faults: [faultAt(at(IoCall.READ, Aim.CONTENTS)), faultAt(at(IoCall.READ, Aim.NEWEST_RECORD))],
    }),
  ),
  /**
   * The last contents of a commit never came, and the device refuses them. The tab ends before its first save. Once the block can be read
   * again, the older contents are there.
   */
  "contents-that-never-came-cannot-be-read-by-a-tab-that-writes-nothing": scenario(
    FIREFOX,
    onlyLastLogArrives,
    turn([sync], { faults: [neverGiven(NEXT_CONTENTS)], ...WRITES_NOTHING }),
    turn([read, sync, mkdir, sync]),
  ),
  /** A mount that can read all has left the commit out, and the tab ended before that was on the disk. So the next one finds it again. */
  "contents-that-never-came-cannot-be-read-after-a-look": scenario(
    FIREFOX,
    onlyLastLogArrives,
    turn([sync], WRITES_NOTHING),
    turn([sync, other, sync], { faults: [neverGiven(NEXT_CONTENTS)] }),
    turn([sync, mkdir, sync]),
  ),
  /**
   * The same when a tab that can read all has left the commit out, but its first flush fails and the power goes. The commit is still
   * there then, and it isn't one of the states that this tab has made.
   */
  "contents-that-never-came-cannot-be-read-after-a-failed-save": scenario(
    FIREFOX,
    onlyLastLogArrives,
    turn([sync, chmod, sync], {
      faults: [fault({ call: IoCall.FLUSH, kind: FaultKind.BROKEN })],
      ...powerCut(),
    }),
    turn([sync, other, sync], { faults: [neverGiven(NEXT_CONTENTS)] }),
    turn([sync, mkdir, sync]),
  ),
  /** Two tabs in turn save only the log of a commit, both in the same place. A mount that can read all has left out the second one too. */
  "contents-that-never-came-twice-cannot-be-read-after-a-look": scenario(
    FIREFOX,
    onlyLastLogArrives,
    turn([write, sync], { ...onlyLastLog, stop: at(IoCall.FLUSH, Aim.LOG) }),
    turn([sync], WRITES_NOTHING),
    turn([sync, other, sync], { faults: [neverGiven(NEXT_CONTENTS)] }),
    turn([sync, mkdir, sync]),
  ),
  /** The commit is about a file that a program had open when it was deleted. The mount after that says the same as the page has heard. */
  "contents-of-a-deleted-file-that-never-came-cannot-be-read": scenario(
    FIREFOX,
    turn([write, sync, other, keepOther, unlinkOther, sync], onlyLastLog),
    turn([sync], { faults: [neverGiven(NEXT_CONTENTS)] }),
    turn([sync, mkdir, sync]),
  ),
  /** Here it refuses only one read. */
  "contents-that-never-came-cannot-be-read-once": scenario(
    FIREFOX,
    onlyLastLogArrives,
    turn([sync, other, sync], { faults: [notGivenOnce(NEXT_CONTENTS)] }),
    turn([sync, mkdir, sync]),
  ),
  /**
   * A mount that can read all has left such a commit out, saved something, and written another commit over its log. Of that one only the
   * log arrives too, and nobody can see what it has done: it made a file, and deleted it while it was open.
   */
  "contents-that-never-came-cannot-be-read-after-another-commit": scenario(
    FIREFOX,
    onlyLastLogArrives,
    turn([sync, chmod, sync, other, keepOther, unlinkOther, sync], onlyLastLog),
    turn([sync, mkdir, sync], { faults: [neverGiven(NEXT_CONTENTS)] }),
    turn([sync, other, sync]),
  ),
  /** Two blocks never came, and the device refuses the first. The second one tells the mount that the commit was not saved. */
  "contents-that-never-came-cannot-all-be-read": scenario(
    FIREFOX,
    turn([write, sync, twoBlocks, sync], onlyLastLog),
    turn([sync], { faults: [neverGiven(NEXT_CONTENTS)], ...WRITES_NOTHING }),
    turn([sync, mkdir, sync]),
  ),
  /** The file cannot grow, but that is no full disk. */
  "restart-sounds-like-a-full-disk": scenario(
    WEBKIT,
    turn(makesFileGrow.concat(sync), {
      faults: [fault({ call: IoCall.RESIZE, kind: FaultKind.RESTARTED })],
    }),
    turn([read]),
  ),
  /**
   * The first tab saves and is hidden, the second one only looks and is hidden. The first saves again, with the mark that
   * the second one knows, and is hidden. The second comes back and takes the volume for unchanged.
   */
  "owner-returns-to-an-old-mark": scenario(
    FIREFOX,
    turn([write, sync], HIDDEN),
    turn([rest], { ...SECOND, ...HIDDEN }),
    turn([other, sync], HIDDEN),
    turn([rest], SECOND),
    turn([read], { tab: 2 }),
  ),
  /**
   * The first tab has contents on the disk whose commit was refused. The second would write its own there, and ends before: its
   * mark comes first.
   */
  "ends-before-its-mark-over-contents": scenario(
    FIREFOX,
    turn([write, sync, write, sync], {
      ...HIDDEN,
      faults: [refusesLog(1, FOREVER)],
    }),
    turn([other, sync], { ...SECOND, ...endsAtItsMark }),
    turn([sync], { ...powerCut() }),
    turn([read]),
  ),
  /**
   * A mount finds both records, and cannot read one of them when it looks again. Its tab only reads, is hidden and comes back, and has
   * to know its own volume.
   */
  "root-record-cannot-be-read-again": scenario(
    FIREFOX,
    turn([write, sync]),
    turn([read], {
      ...SECOND,
      ...HIDDEN,
      faults: [faultAt(at(IoCall.READ, Aim.NEWEST_RECORD, 1))],
    }),
    turn([other, sync], SECOND),
    turn([read]),
  ),
  /** The first tab has a tree that no root record names yet. The second writes contents there, and ends. */
  "ends-before-its-mark-over-a-tree": scenario(
    FIREFOX,
    turn([write, sync, rest], { ...NEW_TREES, ...HIDDEN }),
    turn([large, sync], { ...SECOND, ...endsAtItsMark }),
    turn(namesTree),
    turn([read]),
  ),
  /**
   * A file gets new blocks while a new tree is being written, and the tree takes an old one of them. No crash is needed:
   * the next mount hands that block out, and the one after it cannot read the tree or its map.
   */
  "tree-takes-a-block-just-freed": packed(
    FIREFOX,
    turn(
      [threeBlocks, twoBlocks, sync, unlinkOther, sync].concat(
        [meanwhile(twoBlocks), whileTreeIsWritten, meanwhile(sync), rest],
        namesTree,
      ),
      ONE_NEW_TREE,
    ),
    turn([op(OpKind.WRITE, { path: "/c", length: 3 * BLOCK }), sync]),
    turn([read]),
  ),
  /**
   * The same with a file that is saved again after the first nodes of the tree. The disk refuses the commit after that, so
   * the disk Worker flushes until nothing is held back. Now the old block is free, and the tree still needs one for its map.
   * That is finished before the next commit. The next tab makes no tree of its own, which would take the place of this one,
   * and after a few commits it hands the old block out. The first tab ends before it has set room aside, or the tree would find
   * a block there and wait for none.
   */
  "tree-takes-a-block-held-back-before": packed(
    FIREFOX,
    turn([twoBlocks, sync], { stop: at(IoCall.WRITE, Aim.ROOM) }),
    turn([chmod, sync, later(write, 11), meanwhile(sync), later(chmod, 6), meanwhile(sync)], {
      ...ONE_NEW_TREE,
      faults: [refusesLog(2)],
    }),
    turn([...chmodAndSync(APART + 1), third, sync]),
    turn([read]),
  ),
  /**
   * The log refuses a commit once. Its file is deleted, and the next try saves both in one group, which names contents
   * in a block that is free after it. The next owner writes there, and the machine stops before its commit arrives. Now
   * the group from before looks as if its contents had never arrived.
   */
  "last-commit-names-a-free-block": scenario(
    CHROMIUM,
    turn([other, sync, unlinkOther, sync], refusedOnce),
    turn([write], onlyChunkLost),
    turn([read]),
  ),
  /**
   * The same in one tab. It comes back so often that the block may be used again, while the group that names it is still
   * the last one. Then the machine stops with new contents there, and without the commit they belong to.
   */
  "last-commit-names-a-block-in-use-again": packed(
    CHROMIUM,
    turn([other, sync, unlinkOther, sync], { ...refusedOnce, ...HIDDEN }),
    ...comesBackOften,
    turn([write], onlyChunkLost),
    turn([read]),
  ),
  /** The group has two files, one of them deleted again. The contents of the other are the only ones that count. */
  "refused-commit-leaves-one-file": scenario(
    CHROMIUM,
    turn([write, other, sync, unlinkOther, sync], refusedOnce),
    turn([large], onlyChunkLost),
    turn([read]),
  ),
  /** The group gives a block up because its file got shorter. */
  "refused-commit-is-cut": packed(
    CHROMIUM,
    turn(
      [threeBlocks, sync, op(OpKind.TRUNCATE, { path: "/b", length: BLOCK }), sync],
      refusedOnce,
    ),
    turn([write], onlyChunkLost),
    turn([op(OpKind.READ, { path: "/b" })]),
  ),
  /** The group gives a block up because the same page got new contents. */
  "refused-commit-is-written-over": packed(
    CHROMIUM,
    turn([other, sync, meanwhile(other), sync], refusedOnce),
    turn([write], onlyChunkLost),
    turn([op(OpKind.READ, { path: "/b" })]),
  ),
  /** The first file is deleted and another one written while the disk refuses the commit. One group has both. */
  "refused-commit-meets-another-file": packed(
    CHROMIUM,
    turn([other, sync, meanwhile(unlinkOther), meanwhile(write), sync], refusedOnce),
    turn([large], onlyChunkLost),
    turn([read]),
  ),
  /** The same with one file, which is cut and written over. */
  "refused-commit-is-cut-and-written-over": packed(
    CHROMIUM,
    turn([threeBlocks, sync, meanwhile(cutOther), meanwhile(other), sync], refusedOnce),
    turn([twoBlocks], onlyChunkLost),
    turn([op(OpKind.READ, { path: "/b" })]),
  ),
  /** The file is deleted, but a program still has it open. So the group leaves its block in use, and the next owner frees it. */
  "refused-commit-has-an-open-file": packed(
    CHROMIUM,
    turn([other, keepOther, sync, unlinkOther, sync], refusedOnce),
    turn([write], onlyChunkLost),
    turn([write, sync, chmod, sync]),
    turn([read]),
  ),
  /** A file without a name gets new contents, which nobody can see after the tab has ended. */
  "open-file-has-no-name": packed(
    WEBKIT,
    turn([other, keepOther, sync, unlinkOther, writeKept, sync, writeKept, sync, readKept]),
    turn([write, sync, rest, chmod, sync], NEW_TREES),
    turn([read]),
  ),
  /** That file ends with the last program that has it open, and the next contents can take its blocks. */
  "file-without-a-name-is-closed": packed(
    WEBKIT,
    turn(
      [write, other, keepOther, unlinkOther, writeKept, sync, op(OpKind.KEEP), sync, write, sync],
      powerCut(),
    ),
    turn([read]),
  ),
  /**
   * The file with the highest number is deleted, and a new tree has only what is left. The next owner must not give that
   * number away again.
   */
  "number-of-a-deleted-file": scenario(
    CHROMIUM,
    turn([write, other, sync, unlinkOther, sync, rest, ...namesTree], NEW_TREES),
    turn([op(OpKind.WRITE, { path: "/c", length: BLOCK }), sync]),
    turn([read]),
  ),
  /**
   * The disk refuses the commit that comes with a new tree's root record, and the tab ends before the next try. By then both
   * places name that tree, so nothing in the log says how late it was. Then the clock is a day back.
   */
  "clock-is-put-back": scenario(
    CHROMIUM,
    turn([write, sync, rest, chmod, sync], {
      ...NEW_TREES,
      stop: at(IoCall.WRITE, Aim.LOG, 2),
      faults: [refusesLog(1)],
    }),
    turn([chmod, sync, write, sync], { ahead: -DAY_MS }),
    turn([read]),
  ),
  /**
   * The file has new contents, but the disk refuses their chunk, and the machine stops in the next try. So what was saved
   * still has the old block in use, and the new file of that try must not be there.
   */
  "refused-commit-frees-nothing": packed(
    CHROMIUM,
    turn([write, sync, write, sync, meanwhile(other), sync], {
      ...killedAtFlushOf(Aim.LOG, 1),
      ...losing(Aim.LOG),
      faults: [refusesLog(1)],
    }),
    turn([read]),
  ),
  /**
   * Of the commit that names a second tree only the contents arrive. They must not be in a block of the first tree. Both
   * records lead to that one, which takes some commits between the two trees.
   */
  "old-tree-is-still-named": packed(
    CHROMIUM,
    turn(
      Array.from({ length: 24 }, (_, i) => [
        op(OpKind.WRITE, { path: `/x${i % 5}`, length: BLOCK }),
        sync,
        rest,
      ]).flat(),
      {
        checkpointAt: 8 * BLOCK,
        ...killedAtFlushOf(Aim.TREE_RECORD, 1),
        ...bringing(Aim.CONTENTS),
      },
    ),
    turn([read]),
  ),
  /** The file ends before the first nodes of a tree arrive. What is there afterwards must not count as the rest of it. */
  "ends-while-a-tree-is-written": scenario(
    WEBKIT,
    turn([write, sync, rest, ...namesTree], {
      ...NEW_TREES,
      faults: [faultAt(at(IoCall.WRITE, Aim.NODE), { kind: FaultKind.ENDED })],
    }),
    turn([read]),
  ),
  /** Three flushes in a row end the file while a program waits for a page that can be read. The fourth is well. */
  "page-is-needed-while-the-file-ends": scenario(
    WEBKIT,
    turn([write, sync]),
    turn([chmod, sync, meanwhile(read), sync], {
      faults: [faultAt(at(IoCall.FLUSH, Aim.RECORD_AGAIN, 1), { times: 3, kind: FaultKind.ENDED })],
    }),
  ),
  /** A program waits for a page of a file, and another one writes over that page while the disk reads the old one. */
  "page-changes-while-it-comes": waiting([later(same, 2)]),
  /** The same, one pause of the disk Worker earlier. The core in Rust takes the lock less often, and reads there. */
  "page-changes-as-soon-as-it-is-expected": waiting([later(same, 1)]),
  /** The same, and the file's place in the table goes to another file. */
  "file-goes-while-its-page-comes": waiting([later(unlink, 2), meanwhile(third)]),
  /** The last page of a long file, so a map comes from the tree first. The file gets a new map before that one is there. */
  "file-gets-a-new-map-while-the-old-one-comes": waitingForMap([
    later(cut, 1),
    meanwhile(writeLast),
  ]),
  /** The same map, and all but its first places were cut off. They are empty when the file is long again. */
  "file-is-cut-while-its-map-comes": waitingForMap([meanwhile(cutInMap), meanwhile(grow)]),
  /** A file whose contents are elsewhere gets another name, a second one and another mode, in the log and in a tree. */
  "file-says-what-its-contents-are": {
    ...scenario(
      CHROMIUM,
      turn([install, sync, rename, sync, link, sync, rest, chmodOther, sync], NEW_TREES),
      turn([chmodOther, sync]),
    ),
    isForgetful: true,
    harms: EVERY_ONE,
  },
  /** They come in steps, and tabs end in between. Of two files one has all of them in the end. */
  "contents-arrive-in-steps": {
    ...scenario(
      CHROMIUM,
      turn([installMapped, pendThird, sync, bring, sync, rest, chmod, sync], NEW_TREES),
      turn([bring, bringThird, sync], powerCut()),
      turn([arrive, bringThird, sync], NEW_TREES),
    ),
    harms: EVERY_ONE,
  },
  /** An update says that the contents are others now, and shorter, when the old ones had begun to arrive. */
  "old-contents-had-begun-to-arrive": scenario(
    CHROMIUM,
    turn([installMapped, bring, sync, installShorter, sync, arrive, grow, read, sync]),
    turn([read]),
  ),
  /** The same when nobody wants the contents any more: the file is empty, and then it grows. */
  "emptied-file-had-begun-to-arrive": scenario(
    CHROMIUM,
    turn([pendMapped, bring, sync, empty, sync, grow, read, sync]),
    turn([read]),
  ),
  "cut-file-had-begun-to-arrive": scenario(
    CHROMIUM,
    turn([installMapped, bring, sync, cutAll, sync, grow, read, sync]),
    turn([read]),
  ),
  /** Whoever makes a file longer clears what a cut has left of its last page, in memory and in one that comes from the disk. */
  "old-bytes-behind-a-cut": scenario(
    CHROMIUM,
    turn([write, cutShort, growAgain, read, write, cutShort, writeBehind, read]),
    turn([write, cutShort, writeLongBehind, read, write, cutShort, sync], SECOND),
    turn([growAgain, read, sync], { tab: 2 }),
    turn([read]),
  ),
  /** On Linux it has new times then. */
  "empty-file-is-emptied": scenario(
    CHROMIUM,
    turn([empty, empty, sync, empty, sync]),
    turn([read]),
  ),
  /**
   * The clock is a day back. What changes now is later than all before, but programs see the clock's own time. It is the same for
   * the two that come while the disk Worker writes, and another one for each of the others.
   */
  "empty-file-is-emptied-on-an-old-clock": scenario(
    CHROMIUM,
    turn([empty, sync], { ahead: DAY_MS }),
    turn([other, sync, meanwhile(empty), meanwhile(empty), sync, empty, empty, sync]),
    turn([read]),
  ),
  /** The volume says when each of these changes was made. */
  "empty-file-is-emptied-in-one-millisecond": scenario(
    CHROMIUM,
    ...clockTurns["empty-file-is-emptied-in-one-millisecond"],
  ),
  "times-of-every-change": scenario(CHROMIUM, ...clockTurns["times-of-every-change"]),
  "times-of-every-change-on-an-old-clock": scenario(
    CHROMIUM,
    ...clockTurns["times-of-every-change-on-an-old-clock"],
  ),
  "new-files-on-an-old-clock": scenario(CHROMIUM, ...clockTurns["new-files-on-an-old-clock"]),
  "clock-is-a-little-behind": scenario(CHROMIUM, ...clockTurns["clock-is-a-little-behind"]),
  "clock-is-some-seconds-behind": scenario(CHROMIUM, ...clockTurns["clock-is-some-seconds-behind"]),
  /** Of a long file most pages are there, and whoever empties it is ended on the way. */
  "emptying-ends-between-two-steps": scenario(
    CHROMIUM,
    turn([pendLarge, bringLarge, sync, begin(empty), sync, read]),
    turn([read]),
  ),
  /**
   * A long file gets a shorter length that is not 0, while most of its contents are missing. They have to come first, or
   * nobody would know any more what belongs before the new end. Whoever does it is ended on the way.
   */
  "missing-contents-are-cut-to-a-part": scenario(
    CHROMIUM,
    turn([
      pendLarge,
      bring,
      sync,
      begin(op(OpKind.TRUNCATE, { length: 10 * BLOCK + 100 })),
      read,
      sync,
      op(OpKind.TRUNCATE, LARGE),
      read,
      sync,
    ]),
    turn([read]),
  ),
  /**
   * The file is the new version of a program by then. The next start has nothing to do, and nothing of the old one comes back when it
   * grows.
   */
  "update-ends-between-two-steps": scenario(
    CHROMIUM,
    turn([op(OpKind.INSTALL, LARGE), bringLarge, sync, begin(installSame), sync]),
    turn([installSame, sync, grow, read, sync]),
    turn([read]),
  ),
  /** One that has its contents only gets shorter, and nothing is behind its new end when it grows. */
  "cutting-ends-between-two-steps": {
    ...scenario(
      CHROMIUM,
      turn([
        op(OpKind.WRITE, LARGE),
        sync,
        begin(cut),
        sync,
        read,
        op(OpKind.TRUNCATE, LARGE),
        read,
        sync,
      ]),
      turn([read]),
    ),
    // Give the initial write room for all 300 pages. A short write can leave just one step to cut.
    pages: 512,
  },
  /** What somebody has made or changed stays when the system image has something of that name. */
  "programs-take-no-names-from-others": scenario(
    CHROMIUM,
    turn([write, mkdir, symlink, pendThird, sync]),
    turn([
      install,
      ...["/d", "/l", "/c"].map((path) => op(OpKind.INSTALL, { path, length: 100 })),
      sync,
      read,
    ]),
    turn([unlink, install, arrive, installShorter, read, sync]),
  ),
  /**
   * More than a quarter of the cache is changed, so the disk Worker writes it before any commit names it. The sync that
   * comes then has to wait for that commit, and the power goes before its flush.
   */
  "sync-comes-after-room-was-made": {
    ...scenario(
      CHROMIUM,
      turn([write, sync, writeCrowd, sync], {
        ...powerCut(),
        ...killedAtFlushOf(Aim.LOG, 1),
      }),
      turn([read]),
    ),
    pages: SMALL_CACHE,
  },
  /** The same over contents that are saved. Until the commit, a crash shows those, whatever was written meanwhile. */
  "room-is-made-over-saved-contents": {
    ...packed(
      CHROMIUM,
      turn(
        [
          writeCrowd,
          sync,
          writeCrowd,
          readLast,
          op(OpKind.WRITE, { path: "/b", ...CROWD }),
          read,
          sync,
        ],
        NEW_TREES,
      ),
      turn([read, op(OpKind.READ, { path: "/b" })]),
    ),
    pages: SMALL_CACHE,
  },
  /** A program reads a file that is longer than the cache while another one has changes in most of it. */
  "read-needs-the-room-of-changes": {
    ...scenario(
      CHROMIUM,
      turn([
        op(OpKind.WRITE, { path: "/b", ...LARGE }),
        sync,
        writeCrowd,
        op(OpKind.READ, { path: "/b" }),
        chmod,
        meanwhile(readLast),
        sync,
      ]),
      turn([read]),
    ),
    pages: SMALL_CACHE,
  },
  /** The cache is too small for the contents, and the disk Worker is in the middle of a commit. */
  "contents-wait-for-room": {
    ...scenario(
      CHROMIUM,
      turn([pendLarge, other, sync, meanwhile(arrive), sync, read]),
      turn([read]),
    ),
    pages: SMALL_CACHE,
  },
  /**
   * The same on a disk that is full for a moment. The program that waits hears that the disk is full. The read after the next
   * sync does not get the error that was meant for it.
   */
  "contents-wait-for-room-on-a-full-disk": {
    ...scenario(
      CHROMIUM,
      turn([pendLarge, other, sync, meanwhile(arrive), sync, read], {
        faults: [faultAt(at(IoCall.WRITE, Aim.CONTENTS), { times: 2, kind: FaultKind.FULL })],
      }),
      turn([read]),
    ),
    pages: SMALL_CACHE,
  },
  /** Meanwhile another program throws them away, and writes something else. */
  "contents-go-while-they-wait-for-room": {
    ...scenario(
      CHROMIUM,
      turn([pendLarge, other, sync, meanwhile(arrive), sync, grow, read, sync], {
        beside: [meanwhile(empty), meanwhile(write)],
      }),
      turn([read]),
    ),
    pages: SMALL_CACHE,
  },
  /** The disk refuses the commit that says so, and the next one also has what came after it. */
  "refused-commit-tells-of-contents": {
    ...scenario(
      CHROMIUM,
      turn([other, sync, install, sync, arrive, sync], refusedOnce),
      turn([unlink, installShorter, sync, empty, sync], refusedOnce),
      turn([unlink, install, sync, unlink, pendThird, sync], refusedOnce),
    ),
    harms: EVERY_ONE,
  },
  /** A file is emptied, so its contents are here again, and later they are elsewhere once more. */
  "file-with-other-contents-is-emptied": scenario(
    CHROMIUM,
    turn([install, sync, rest, chmod, sync, empty, sync, write, sync], NEW_TREES),
    turn([unlink, installShorter, sync]),
    turn([arrive, sync]),
  ),
  /**
   * A name goes while the commit is under way that saves it, and then it is given to something else. Its directory may
   * not leave memory before the next commit, or the disk brings the old name back.
   */
  "name-goes-during-a-commit": {
    ...scenario(
      CHROMIUM,
      turn([mkdir, writeInside, writeBeside, sync, meanwhile(unlinkInside), mkdirInside, sync]),
    ),
    isForgetful: true,
  },
  /**
   * Files enough for a tree of several nodes, which all leave memory after each commit. Every round writes some of them
   * to other blocks and reads the others again.
   */
  "nodes-leave-memory": {
    ...scenario(CHROMIUM, turn(changeEachFile, NEW_TREES), turn([read])),
    names: MANY_FILES,
    isForgetful: true,
  },
  /** The file ends in the middle of a tab's newest root record, and nobody else was there. */
  "own-root-record-is-torn": scenario(
    CHROMIUM,
    turn([write, sync], HIDDEN),
    turn([other, sync], HIDDEN),
    turn([mkdir, sync, chmod, sync], {
      faults: [tearsRecord(Aim.MARK, WITH_MARK, { kind: FaultKind.TORN_ENDED })],
    }),
    turn([read]),
  ),
  /** The disk takes nothing of a tab's root record, and the file ends when the tab writes it once more. Nobody else was there. */
  "own-root-record-is-refused": scenario(
    CHROMIUM,
    turn([write, sync]),
    turn([other, sync, mkdir, sync], {
      faults: [
        tearsRecord(Aim.MARK, 0),
        faultAt(at(IoCall.WRITE, Aim.MARK, 1), { kind: FaultKind.ENDED }),
      ],
    }),
    turn([read]),
  ),
  /**
   * A piece of a newer root record has made the older one useless. The next tab wants to write the older one's number again, and
   * of that only the beginning arrives. So the older record is whole again, although nobody has written it.
   */
  "old-root-record-is-whole-again": scenario(
    CHROMIUM,
    turn([write, sync, chmod, sync], {
      ...NEW_TREES,
      faults: [tearsRecord(Aim.TREE_RECORD, WITH_FIRST_OF_MARK, { kind: FaultKind.TORN_ENDED })],
    }),
    turn([other, sync], {
      faults: [tearsRecord(Aim.MARK, WITH_NUMBER, { kind: FaultKind.TORN_ENDED })],
    }),
    turn([read]),
  ),
  /** The file ends for a tab while such a piece is there, and before the tab has written anything. It goes on. */
  "old-piece-of-a-root-record": scenario(
    CHROMIUM,
    turn([write, sync, chmod, sync], {
      faults: [tearsRecord(Aim.PLAIN_RECORD, WITH_MARK, { kind: FaultKind.TORN_ENDED })],
    }),
    turn([other, sync], {
      faults: [faultAt(at(IoCall.WRITE, Aim.RECORD_AGAIN), { kind: FaultKind.ENDED })],
    }),
    turn([read]),
  ),
  /**
   * The mark is refused once. Later it is there, and writing it again fails, which changes nothing: the bytes are the same. After the
   * tab was hidden it tears its next mark, and then nobody may go over the only one that is left.
   */
  "both-root-records-are-torn": scenario(
    CHROMIUM,
    turn([write, sync], HIDDEN),
    turn([chmod, sync, other, sync], {
      ...SECOND,
      ...HIDDEN,
      faults: [
        faultAt(at(IoCall.WRITE, Aim.MARK), { kind: FaultKind.FULL }),
        faultAt(
          { ...at(IoCall.WRITE, Aim.RECORD_AGAIN), since: { call: IoCall.WRITE, what: Aim.MARK } },
          { kind: FaultKind.TORN, bytes: WITH_MARK, times: FOREVER },
        ),
      ],
    }),
    turn([mkdir, sync], {
      ...SECOND,
      ...HIDDEN,
      faults: [tearsRecord(Aim.MARK, WITH_MARK, { times: FOREVER })],
    }),
    turn([read], { tab: 2 }),
  ),
  /** Another tab saves something, and then a write tears its newest root record. The first tab finds its own mark in the other one. */
  "visitor-tears-its-root-record": scenario(
    CHROMIUM,
    turn([write, sync], HIDDEN),
    turn([other, sync], { ...SECOND, ...HIDDEN }),
    turn([chmodOther, sync], {
      ...SECOND,
      ...HIDDEN,
      faults: [tearsRecord(Aim.MARK, WITH_MARK, { times: FOREVER })],
    }),
    turn([mkdir, sync], HIDDEN),
    turn([read], { tab: 2 }),
  ),
  /** A tree, then several commits that only the log has, with one of everything. In the end each block is harmed alone. */
  "every-block-is-harmed": {
    ...scenario(
      CHROMIUM,
      turn(
        [
          mkdir,
          writeInside,
          writeBeside,
          large,
          symlink,
          threeBlocks,
          sync,
          rest,
          ...settlesTrees,
          write,
          sync,
          ...chmodAndSync(5 * APART),
        ],
        NEW_TREES,
      ),
      turn([same, sync, chmod, sync, other, sync, chmod, sync]),
    ),
    harms: EVERY_ONE,
  },
  /**
   * The places of a file's contents are in the tree, and a later change of its mode is in the log. When the node of the
   * tree is harmed, a rescue has the file from the log, but does not know where its contents are.
   */
  "rescue-knows-half-of-a-file": {
    ...scenario(CHROMIUM, turn([write, sync, rest, ...namesTree], NEW_TREES), turn([chmod, sync])),
    harms: EVERY_ONE,
  },
  /**
   * The same, and a tree gets that block while the group is still the last one. The next owner has nothing to save, but it was
   * hidden so often that the block is free. A sync then brings its mark, and only after that it may write a tree. The mount
   * after it finds a node there instead of the contents, and has to know that nobody needs them any more.
   */
  "tree-in-a-block-of-the-last-commit": packed(
    CHROMIUM,
    turn([other, sync, unlinkOther, sync], refusedOnce),
    ...comesBackOften,
    turn([sync, rest], {
      ...NEW_TREES,
      hits: [{ ...at(IoCall.WRITE, Aim.NODE), block: FIRST_CONTENTS }],
    }),
    turn([read]),
  ),
  /** Two tabs end while they free an old folder, after the first commit of that. The next one goes on. */
  "an-old-folder-is-freed-between-power-cuts": withOld(
    scenario(
      CHROMIUM,
      turn([write, sync], { ...killedAtFlushOf(Aim.LOG, 2), ...powerCut(), probes: 4 }),
      turn([other, sync], { ...killedAtFlushOf(Aim.LOG, 2), ...powerCut(), probes: 4 }),
      turn([chmod, sync], { ...NEW_TREES, ...HIDDEN, probes: 4 }),
      turn([read], SECOND),
    ),
  ),
  /** The file ends while the old folder is read, and the open tab goes on where it was. */
  "an-old-folder-is-freed-in-a-file-that-ends": withOld(
    scenario(
      WEBKIT,
      turn([write, sync, rest, chmod, sync], {
        ...NEW_TREES,
        faults: [
          faultAt(at(IoCall.READ, Aim.NODE, 1), { kind: FaultKind.ENDED }),
          faultAt(at(IoCall.WRITE, Aim.CONTENTS), { kind: FaultKind.ENDED }),
        ],
      }),
      turn([read]),
    ),
  ),
} satisfies Record<string, DiskInput>
export type CaseName = keyof typeof cases
export const caseNames = Object.keys(cases) as CaseName[]
