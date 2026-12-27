import { Engine, FaultKind, IoCall, type Fault, type IoPoint } from "./device.ts"
import { AfterFailure, BLOCK, Survival, type Survivors } from "./medium.ts"
import { KEPT, OpKind, type Op } from "./model.ts"
import { ALWAYS_ON, FILLED, ONE_LOG, type DiskInput } from "./scenario.ts"
import { fc } from "../engine.ts"
import { End, type Turn } from "./tab.ts"
import { ROOT_BYTES } from "./whole-roots.ts"

/** What a search tries. Few files on a crowded volume, so that blocks are given up and used again all the time. */
const PATHS = ["/a", "/a", "/a", "/b", "/b", "/b", "/d", "/d/a", FILLED, KEPT]
const path = fc.constantFrom(...PATHS)
const OFFSETS = [0, 0, 100, BLOCK, 16 * BLOCK]
const LENGTHS = [BLOCK, BLOCK, 100, 3 * BLOCK, 16 * BLOCK, 0]
/** Contents that are elsewhere come in several steps, and some are so long that they also go in several. */
const LENGTHS_ELSEWHERE = [100, 3 * BLOCK, 20 * BLOCK, 20 * BLOCK, 60 * BLOCK, 300 * BLOCK]
/** Together with trees and files of the usual size, this leaves less than 64 free blocks in the first segment. */
const CROWDED = 176
/** So many names that they take several nodes of a tree. */
const MANY = 60
const DAY_MS = 86_400_000
const calm = fc.constant(false)
const busy = fc.constant(true)

const survivors: fc.Arbitrary<Survivors> = fc.record({
  kind: fc.constantFrom(...Object.values(Survival)),
  // A commit is two to four writes, and what is lost of them matters most.
  at: fc.constantFrom(0, 0, 0, 1, 1, 2, 3, 5),
  lengthsLost: fc.constantFrom(0, 0, 1, 2),
})

// ---- Requests ----

function request(
  kind: fc.Arbitrary<OpKind>,
  isBusy: fc.Arbitrary<boolean>,
  lengths: readonly number[] = LENGTHS,
): fc.Arbitrary<Op> {
  return fc.record({
    kind,
    path,
    to: path,
    at: fc.constantFrom(...OFFSETS),
    length: fc.constantFrom(...lengths),
    fill: fc.constantFrom(0, 1),
    ms: fc.constantFrom(10, 60, 2_000),
    busy: isBusy,
    // A commit lets others go on about ten times, and a tree a little less often.
    skip: fc.oneof(fc.constant(0), fc.nat({ max: 12 })),
    isCutOff: fc.constantFrom(false, false, true),
  })
}

const only = (kind: OpKind): fc.Arbitrary<OpKind> => fc.constant(kind)
const {
  WRITE,
  CHMOD,
  UNLINK,
  RENAME,
  TRUNCATE,
  MKDIR,
  SYNC,
  REST,
  READ,
  KEEP,
  EMPTY,
  INSTALL,
  PEND,
  BRING,
  ARRIVE,
} = OpKind
/** A loss comes so seldom that the directed cases say when somebody has seen it. */
const KINDS = Object.values(OpKind).filter((kind) => kind !== OpKind.FORGET_LOSS)
/** The system image is there before any program runs, so nobody waits while that changes. */
const CHANGES_BESIDE: readonly OpKind[] = [
  WRITE,
  WRITE,
  WRITE,
  CHMOD,
  UNLINK,
  RENAME,
  TRUNCATE,
  MKDIR,
  EMPTY,
  PEND,
  BRING,
  ARRIVE,
]
const changeBeside = fc.constantFrom(...CHANGES_BESIDE)
const change = fc.constantFrom(...CHANGES_BESIDE.concat(INSTALL))
/** Blocks of a file are given up. */
const loss = fc.constantFrom(UNLINK, RENAME, TRUNCATE, EMPTY)
const sync = request(only(SYNC), calm)
const rest = request(only(REST), calm)
const alone = fc.oneof(
  { weight: 4, arbitrary: request(change, fc.boolean()) },
  { weight: 2, arbitrary: request(only(SYNC), fc.boolean()) },
  { weight: 2, arbitrary: rest },
  { weight: 1, arbitrary: request(fc.constantFrom(...KINDS), fc.boolean()) },
)
const saved = fc.tuple(request(change, calm), sync)
const remade = fc.tuple(request(loss, calm), request(only(WRITE), calm), sync)
/** A file gets contents that are elsewhere, and then something happens to it. */
const told = fc.tuple(
  request(only(UNLINK), calm),
  request(fc.constantFrom(INSTALL, PEND), calm, LENGTHS_ELSEWHERE),
  sync,
  request(fc.constantFrom(BRING, BRING, ARRIVE), fc.boolean(), LENGTHS_ELSEWHERE),
  request(fc.constantFrom(ARRIVE, INSTALL, RENAME, CHMOD, EMPTY, TRUNCATE), fc.boolean()),
  sync,
)
/** A file is open, and may lose its name. */
const kept = fc.tuple(
  request(only(KEEP), calm),
  request(loss, calm),
  request(change, fc.boolean()),
  sync,
)
/** Others change something and save it while the disk Worker writes a commit, or the tree after one. */
const raced = fc.tuple(
  request(change, calm),
  sync,
  request(fc.oneof({ weight: 3, arbitrary: change }, { weight: 1, arbitrary: only(READ) }), busy),
  request(only(SYNC), busy),
)
const group = fc.oneof(
  { weight: 3, arbitrary: alone },
  { weight: 4, arbitrary: saved },
  { weight: 2, arbitrary: remade },
  { weight: 2, arbitrary: told },
  { weight: 2, arbitrary: raced },
  { weight: 1, arbitrary: kept },
)
const ops = fc.oneof(
  { weight: 9, arbitrary: fc.array(group, { maxLength: 6 }) },
  { weight: 1, arbitrary: fc.array(group, { minLength: 15, maxLength: 40, size: "max" }) },
)

// ---- Moments ----

/**
 * One of the first calls after some flush. All that matters lies between two of them: an owner proves the last commit,
 * then sets its mark, waits for some flushes more, writes contents, a chunk, and the nodes and the map of a tree.
 */
const aroundFlush: fc.Arbitrary<IoPoint> = fc.record({
  call: fc.constant(IoCall.FLUSH),
  flush: fc.constantFrom(0, 1, 1, 2, 2, 3, 3, 4, 5, 6),
  nth: fc.constantFrom(0, 1, 2, 3, 4),
  mounting: calm,
})
/** One of the first writes and flushes for commits. Most owners make so many flushes before that few of the others get there. */
const inCommits: fc.Arbitrary<IoPoint> = fc.record({
  call: fc.constantFrom(IoCall.WRITE, IoCall.WRITE, IoCall.FLUSH),
  nth: fc.constantFrom(0, 0, 1, 1, 2, 3, 4, 6, 9),
  mounting: calm,
  inCommits: busy,
})
const whileMounting: fc.Arbitrary<IoPoint> = fc.record({
  call: fc.constantFrom(...Object.values(IoCall)),
  nth: fc.nat({ max: 5 }),
  mounting: busy,
})
/** The flush itself decides what is saved, so it fails more often than anything else. */
const atFlush: fc.Arbitrary<IoPoint> = fc.record({
  call: fc.constant(IoCall.FLUSH),
  nth: fc.constantFrom(0, 1, 1, 2, 2, 3, 4),
  mounting: calm,
})
const moment = fc.oneof(
  { weight: 4, arbitrary: aroundFlush },
  { weight: 3, arbitrary: atFlush },
  { weight: 5, arbitrary: inCommits },
  { weight: 2, arbitrary: whileMounting },
)
/** When a tab is told to hide. */
const hiding = fc.oneof({ weight: 2, arbitrary: aroundFlush }, { weight: 1, arbitrary: inCommits })
const anyRead: fc.Arbitrary<IoPoint> = fc.record({
  call: fc.constant(IoCall.READ),
  nth: fc.nat({ max: 6 }),
  mounting: fc.boolean(),
})

/** Any number of the bytes of a root record. Its mark is in those from 36 to 43. */
const tornBytes = fc.oneof(
  fc.nat({ max: ROOT_BYTES }),
  fc.constantFrom(0, 20, 36, 40, 44, 64, 124, 127, ROOT_BYTES),
)
const FAULTS = Object.values(FaultKind)
const {
  FULL,
  BROKEN,
  SHORT,
  TORN,
  TORN_ENDED,
  LATE,
  ENDED,
  ENDED_AFTER,
  ENDED_FORGETTING,
  RESTARTED,
} = FaultKind
/** What the disk is like. Most have none, so that a refused call counts. A full one comes twice, because it can go on afterwards. */
const DISKS: readonly (readonly FaultKind[])[] = [
  [],
  [],
  [],
  [BROKEN],
  [BROKEN, FULL, LATE],
  [ENDED, ENDED_AFTER, RESTARTED],
  [ENDED_FORGETTING],
  [BROKEN, ENDED],
  [FULL, SHORT],
  [FULL, SHORT],
  FAULTS,
]
function faultAt(
  point: fc.Arbitrary<IoPoint>,
  kinds: readonly FaultKind[],
  blocks: readonly (number | null)[],
): fc.Arbitrary<Fault> {
  return fc.record({
    point,
    kind: fc.constantFrom(...kinds),
    times: fc.constantFrom(1, 1, 1, 2, 8),
    block: fc.constantFrom(...blocks),
    bytes: tornBytes,
    survivors,
    after: fc.constantFrom(...Object.values(AfterFailure)),
  })
}
const fault = fc.oneof(
  { weight: 5, arbitrary: faultAt(moment, FAULTS, [null]) },
  { weight: 1, arbitrary: faultAt(anyRead, [BROKEN, ENDED], [null, 2, 5]) },
)

// ---- Tabs ----

/** Some tabs only look. */
const nothing: fc.Arbitrary<Op[][]> = fc.array(fc.tuple(rest), { maxLength: 1 })
const turnFields = {
  tab: fc.constantFrom(0, 0, 0, 1),
  checkpointAt: fc.constantFrom(ONE_LOG, BLOCK, 1, 1, 1),
  repeats: fc.constantFrom(null, 0, 1, 2),
  ahead: fc.constantFrom(0, 0, 0, DAY_MS, -DAY_MS),
  ops: fc.oneof({ weight: 4, arbitrary: ops }, { weight: 1, arbitrary: nothing }),
  beside: fc.array(request(changeBeside, busy), { maxLength: 2 }),
  hidden: fc.array(request(fc.oneof(change, only(SYNC)), calm), { maxLength: 2 }),
  // Half of them have none: `freq` says that one of so many is nothing.
  hideAt: fc.option(hiding, { freq: 2 }),
  stop: fc.option(moment, { freq: 2 }),
  sectors: fc.nat({ max: 9 }),
  refusals: fc.constantFrom(0, 0, 0, 1, 20),
  end: fc.constantFrom(End.HIDE, End.HIDE, End.POWER, End.POWER, End.KILL),
  survivors,
  faults: fc.array(fault, { maxLength: 2 }),
  probes: fc.constantFrom(0, 4),
}
const turn: fc.Arbitrary<Turn> = fc.record(turnFields)

/** Many faults need the same kind of end several times. */
const ENDS: readonly (readonly End[])[] = [
  [End.HIDE],
  [End.POWER],
  [End.HIDE, End.POWER],
  [End.HIDE, End.POWER, End.KILL],
]
const CHANGES = KINDS.filter((kind) => !ALWAYS_ON.includes(kind))

/** More than one step frees, and more than the tables take. */
const OLD_FILES = 600

const fields = {
  // With fewer than about 170 it can be too small for one step of a write.
  pages: fc.constantFrom(256, 192),
  engine: fc.constantFrom(...Object.values(Engine)),
  filled: fc.constantFrom(0, 0, CROWDED),
  names: fc.constantFrom(0, 0, 0, MANY),
  isPacked: fc.boolean(),
  isForgetful: fc.boolean(),
  harms: fc.constantFrom(0, 0, 0, 12),
  calls: fc.subarray(CHANGES, { minLength: 1 }),
  faultKinds: fc.constantFrom(...DISKS),
  tabs: fc.constantFrom(1, 1, 1, 2, 3),
  inTurns: fc.constant(true),
  loose: fc.constant(0),
  ends: fc.constantFrom(...ENDS),
  turns: fc.array(turn, { minLength: 1, maxLength: 5 }),
  old: fc.constant(0),
}
/**
 * The old folder goes only after a mount's first save, and in several commits only when these are small. So most ends are at one
 * of the mount's own commits, wherever that is. A volume that is harmed shows what it had, and a rescue the old files too.
 */
const withOld = (input: DiskInput): DiskInput => ({
  ...input,
  harms: 0,
  isForgetful: true,
  turns: input.turns.map((each) => ({ ...each, stop: each.stop && atOwnCommit(each.stop) })),
})
function atOwnCommit(point: IoPoint): IoPoint {
  if (!("mounting" in point)) return point
  const { call, nth, mounting } = point
  return { call, nth, mounting, inCommits: true }
}
export const diskInput: fc.Arbitrary<DiskInput> = fc
  .record({ ...fields, old: fc.constantFrom(0, 0, 0, OLD_FILES) })
  .map((input) => (input.old > 0 ? withOld(input) : input))

/** The most flushes that may be out of order while a volume still opens, see `APART` in `flushes.ts`. */
const LOOSE_MOST = 4
const PROBES = 3
/** The same on a disk that does not keep the order of flushes. The power cuts come before each flush, on copies. */
export const orderInput = (looseMost = LOOSE_MOST): fc.Arbitrary<DiskInput> =>
  fc.record({
    ...fields,
    loose: fc.integer({ min: 1, max: looseMost }),
    harms: fc.constant(0),
    faultKinds: fc.constantFrom<readonly FaultKind[]>([], [], [ENDED, ENDED_AFTER, RESTARTED]),
    turns: fc.array(fc.record({ ...turnFields, probes: fc.constant(PROBES) }), {
      minLength: 1,
      maxLength: 5,
    }),
  })

// ---- Torn root records ----

/**
 * Each owner writes the newest record again, then its mark, which can be number 1 or 4. That gets old enough with some more
 * writes, and its first commit can bring number 5 or 8.
 */
const atRoot: fc.Arbitrary<IoPoint> = fc.record({
  root: fc.constantFrom(0, 0, 0, 1, 1, 2, 3, 4, 5, 8),
})
const tornRoot: fc.Arbitrary<Fault> = fc.record({
  point: atRoot,
  kind: fc.constantFrom<FaultKind>(TORN, TORN, TORN_ENDED),
  times: fc.constantFrom(1, 1, 1, 2, 30),
  block: fc.constant(null),
  bytes: tornBytes,
  survivors,
  after: fc.constant(AfterFailure.WAITING),
})
const TEARS: readonly FaultKind[] = [TORN, TORN_ENDED]
const tornFields = {
  ...turnFields,
  repeats: fc.constantFrom(null, null, 0),
  ops: fc.oneof(
    { weight: 6, arbitrary: fc.array(saved, { minLength: 1, maxLength: 6 }) },
    { weight: 1, arbitrary: ops },
    { weight: 1, arbitrary: nothing },
  ),
  end: fc.constantFrom(End.HIDE, End.HIDE, End.HIDE, End.HIDE, End.POWER, End.KILL),
  stop: fc.option(moment, { freq: 5 }),
  hideAt: fc.option(hiding, { freq: 3 }),
  refusals: fc.constantFrom(0, 0, 0, 1),
  faults: fc.oneof(
    { weight: 2, arbitrary: fc.array(tornRoot, { maxLength: 0 }) },
    { weight: 4, arbitrary: fc.array(tornRoot, { minLength: 1, maxLength: 2 }) },
    { weight: 1, arbitrary: fc.tuple(tornRoot, fault) },
  ),
}
const tornTurn: fc.Arbitrary<Turn> = fc.record(tornFields)
/** On a disk without order each probe goes on for several lives, so one at a time has to do. */
const tornTurnOnce: fc.Arbitrary<Turn> = fc.record({ ...tornFields, probes: fc.constantFrom(0, 1) })
/**
 * Two or three tabs hand the volume over, and every other one of them is refused a root record that arrives in part. With
 * `looseMost`, the disk does not keep the order of up to so many flushes either, which the probes try.
 */
export const tornInput = (looseMost = 0): fc.Arbitrary<DiskInput> =>
  fc.record({
    ...fields,
    filled: fc.constant(0),
    names: fc.constant(0),
    harms: fc.constant(0),
    tabs: fc.constantFrom(1, 2, 2, 2, 3, 3),
    loose: looseMost === 0 ? fc.constant(0) : fc.integer({ min: 1, max: looseMost }),
    faultKinds: fc.constantFrom<readonly FaultKind[]>(
      TEARS,
      TEARS,
      TEARS.concat(ENDED, ENDED_AFTER),
      TEARS.concat(FULL, LATE),
    ),
    ends: fc.constantFrom<readonly End[]>(
      [End.HIDE],
      [End.HIDE, End.POWER],
      [End.HIDE, End.POWER, End.KILL],
    ),
    turns: fc.array(looseMost === 0 ? tornTurn : tornTurnOnce, {
      minLength: 3,
      maxLength: looseMost === 0 ? 8 : 6,
    }),
  })
export const TORN_LOOSE_MOST = LOOSE_MOST
