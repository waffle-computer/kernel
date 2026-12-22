import { bytesToKey } from "../../../../vfs/bytes.js"
import { Errno } from "../../../../vfs/errno.js"
import {
  MutationKind,
  type CommitReceipt,
  type DirectoryEntry,
  type PreparedMutation,
  type VolumeId,
} from "../../../../vfs/types.js"
import { DiskFaultKind } from "./disk-steps.js"
import { ImpossibleOperation, VolumeModel } from "./model.js"
import { compareFacts, type NodeFacts } from "./logical-tree.js"
import { OpenInodes } from "./open-inodes.js"
import {
  OperationKind,
  nameOfOperation,
  type DiskOperation,
  type OperationReply,
} from "./operations.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import { isGone, lostChange, malformedReply, mayRefuse, wrongChange } from "./replies.js"
import type { PublishedRoot, StepDiskOptions } from "./step-disk.js"

/** What a caller of the volume can know when it asks. What it is told is judged by this. */
export interface Moment {
  /** The highest change number a caller knew when it asked. */
  readonly after: bigint
  /** Only a later fault of the disk is a reason to refuse it. */
  readonly faultsBefore: number
  readonly hadLostRoot: boolean
  /** The volume had already gone back to the last root that landed, and takes no more changes. */
  readonly wasBack: boolean
  /** The inodes that some program had open. They are there without a name too. */
  readonly held: ReadonlySet<bigint>
}

/** An operation the volume was asked for. */
export interface RequestedOperation extends Moment {
  readonly operation: DiskOperation
  /** The last change that was on the disk, and the last commit. */
  readonly saved: bigint
  readonly savedCommit: bigint
  reply?: OperationReply
}

/** What a request gets that only applies to a certain version of what it changes. */
const UNMET_EXPECTATIONS: ReadonlySet<number> = new Set([Errno.ESTALE, Errno.EAGAIN])

/** Changes that add nothing. A volume takes them even while it cannot save those before them. */
const FREEING_MUTATIONS: ReadonlySet<PreparedMutation["kind"]> = new Set([
  MutationKind.UNLINK,
  MutationKind.RMDIR,
  MutationKind.RENAME,
  MutationKind.CHMOD,
  MutationKind.SET_TIMES,
])

/** A sync, or a durable publication, that told its caller the data is safe. */
export interface Acknowledgement {
  readonly commit: bigint
  readonly throughMutation: bigint
}

/** An acknowledgement as a caller gets it. */
export interface GivenReceipt extends Acknowledgement {
  readonly kind: string
  readonly volume: VolumeId
}

/** What had been promised at one moment. A check compares an image with the claim of its crash. */
export interface DurabilityClaim {
  readonly commit: bigint
  readonly throughMutation: bigint
  /** Whether a volume must exist at all. */
  readonly formatted: boolean
}

/** What the volume may hold after the changes up to one number. */
export interface ExpectedPrefix {
  /** One state, or several when replies are missing and more than one explanation is left. */
  readonly candidates: readonly VolumeModel[]
  /** Why no state explains the replies. */
  readonly problem?: string
}

/** Too many explanations are left to tell which request a change came from. */
class TooManyExplanations extends Error {}

/** A check of one answer that needs the numbers of the requests it overlapped with. */
interface WaitingCheck {
  readonly overlapped: readonly RequestedOperation[]
  readonly unanswered: Set<RequestedOperation>
  /** Gets the last change that can have been made when the answer was given. */
  readonly run: (last: bigint) => void
}

/** The state after change `seq`. Nothing changes it, but a read may tell more about it. */
interface KnownState {
  readonly seq: bigint
  readonly state: VolumeModel
}

/** What a receipt for data on the disk calls itself. */
const DURABLE: CommitReceipt["kind"] = "durable"

/** Unanswered requests that could fill the same gap multiply; a run with more is not checkable. */
const MAX_CANDIDATES = 256
/** Changes to keep before folding the promised ones into the base state. */
const FOLD_AFTER = 128n

/**
 * Everything one mount of a volume was asked and answered, as plain data. It resolves a prefix when
 * a check asks for it: a durable publication reaches the disk before its caller hears its number.
 */
export class DiskHistory {
  private readonly answered = new Map<bigint, RequestedOperation>()
  private readonly unanswered = new Set<RequestedOperation>()
  /** Those of them whose caller still waits. */
  private readonly underWay = new Set<RequestedOperation>()
  private readonly open = new OpenInodes()
  private waiting: readonly WaitingCheck[] = []
  private readonly published = new Map<bigint, PublishedRoot>()
  private readonly found: Violation[] = []
  private highest: bigint
  private claimed: DurabilityClaim
  /** The last change that a durable root covers, and the commit of that root. */
  private landed: bigint
  private landedCommit: bigint
  /** The change each durable root ends at, from the one this mount began with. */
  private readonly landedRoots = new Map<bigint, bigint>()
  /** What each fault of the disk told the volume. */
  private readonly faults: number[] = []
  private faultsAtSave = 0
  private isBroken = false
  private isBack = false
  /** The disk had no room once, and the volume remembers it. */
  private wasFull = false
  /** The volume was given less room than the work may need. */
  private isLimited = false
  private volume: VolumeId | undefined
  /** The state after the last change below which every number is answered. */
  private known: KnownState | undefined
  /** Hears each time more is promised, before whoever got the promise can use it. */
  onPromise: (() => void) | undefined
  /** Hears of each answer while the state is still the one it was given in. */
  onAnswer: ((operation: DiskOperation, reply: OperationReply) => void) | undefined

  /** What the disk below has to report. */
  readonly diskEvents: StepDiskOptions = {
    onPublish: (root) => this.published.set(root.commitSequence, root),
    onLanded: ({ commitSequence, mutationSeq }) => {
      this.landed = mutationSeq
      this.landedCommit = commitSequence
      this.landedRoots.set(commitSequence, mutationSeq)
      this.faultsAtSave = this.faults.length
    },
    onRootFailed: () => (this.isBroken = true),
    onFault: (fault) => {
      const isFull = fault === DiskFaultKind.QUOTA
      this.faults.push(isFull ? Errno.ENOSPC : Errno.EIO)
      if (isFull) this.wasFull = true
    },
  }

  /** `base` is the state at change `floor`, which every later state builds on. */
  constructor(
    private base = new VolumeModel(),
    private floor = 0n,
    durable: DurabilityClaim = { commit: 0n, throughMutation: 0n, formatted: false },
    /** Of the mounts before. A receipt that is answered again may name one of them. */
    earlierRoots: Iterable<readonly [bigint, bigint]> = [],
  ) {
    this.highest = floor
    this.landed = floor
    this.landedCommit = durable.commit
    this.claimed = durable
    for (const [commit, change] of earlierRoots) this.landedRoots.set(commit, change)
    this.landedRoots.set(durable.commit, durable.throughMutation)
  }

  /** The highest change number a caller was told. */
  get highestAnswered(): bigint {
    return this.highest
  }

  /** How often the disk has failed since the mount began. */
  get faultCount(): number {
    return this.faults.length
  }

  /**
   * How often it had when a root last landed. While its changes cannot be saved, a volume refuses
   * to take more, without another try for each. A sync and a read always try for themselves.
   */
  get faultCountAtSave(): number {
    return this.faultsAtSave
  }

  /** Whether a root failed to reach the disk. The volume then saves nothing more. */
  get hasLostRoot(): boolean {
    return this.isBroken
  }

  /** The last change that is on the disk. */
  get savedChange(): bigint {
    return this.landed
  }

  now(): Moment {
    const { highest: after, isBack: wasBack, isBroken: hadLostRoot } = this
    const held = this.open.kept()
    return { after, wasBack, hadLostRoot, held, faultsBefore: this.faults.length }
  }

  /** A program opened inode `ino`, so it has to stay until `letGo`. */
  hold(ino: bigint): void {
    this.open.hold(ino, () => this.isThere(ino))
  }

  letGo(ino: bigint): void {
    this.open.letGo(ino)
  }

  /** Whether the inode has a name, and no request under way can have removed it. */
  private isThere(ino: bigint): boolean {
    if (this.underWay.size > 0 || this.isBroken) return false
    return this.expectedAt(this.highest).candidates.every((state) => state.named(ino))
  }

  /**
   * Whether the volume has also gone back to the last root that landed. A request from then on
   * meets nothing newer, and whatever would change or save the volume fails.
   */
  get hasGoneBack(): boolean {
    return this.isBack
  }

  /** The volume dropped what is not on the disk. After any fault but a lost root it saved all first. */
  wentBack(): void {
    if (this.isBroken) this.isBack = true
  }

  /**
   * A caller that waited for a root since `asked` got an error. If the root was lost meanwhile, the
   * caller may only hear of it once the volume has gone back and said so.
   */
  failedToSave({ hadLostRoot }: Moment): void {
    if (hadLostRoot || !this.isBroken || this.isBack) return
    this.report(DiskProperty.REPLIES, "the volume lost a root and did not say that it went back")
    this.isBack = true
  }

  /** What went wrong while the volume ran, apart from any crash. */
  get violations(): readonly Violation[] {
    return this.found
  }

  /**
   * Call before the volume sees the request, so that a crash inside it knows of it. `triesItself`
   * when an earlier save that failed is no reason to refuse it.
   */
  request(operation: DiskOperation, triesItself = isFreeing(operation)): RequestedOperation {
    const now = this.now()
    const requested: RequestedOperation = {
      ...now,
      operation,
      faultsBefore: triesItself ? now.faultsBefore : this.faultsAtSave,
      saved: this.landed,
      savedCommit: this.landedCommit,
    }
    this.unanswered.add(requested)
    this.underWay.add(requested)
    return requested
  }

  /** The volume wants to be asked again later, and did nothing yet. */
  withdraw(requested: RequestedOperation): void {
    this.unanswered.delete(requested)
    this.leave(requested)
  }

  answer(requested: RequestedOperation, reply: OperationReply): void {
    const { operation, after, wasBack } = requested
    this.unanswered.delete(requested)
    this.onAnswer?.(operation, reply)
    const malformed = malformedReply(operation, reply)
    if (malformed) this.report(DiskProperty.REPLIES, malformed)
    if (wasBack) {
      const detail = `a ${nameOfOperation(operation)} was answered after the volume had broken`
      this.report(DiskProperty.REPLIES, detail)
    }
    if (reply.unchanged) this.checkUnchanged(requested, reply)
    else if (this.answered.has(reply.mutationSeq) || reply.mutationSeq <= after) {
      this.report(DiskProperty.REPLIES, `change ${reply.mutationSeq} was answered twice`)
    } else this.accept(requested, reply)
    this.leave(requested)
  }

  private accept(requested: RequestedOperation, reply: OperationReply): void {
    requested.reply = reply
    this.answered.set(reply.mutationSeq, requested)
    if (reply.mutationSeq > this.highest) this.highest = reply.mutationSeq
    this.check(requested, () => {
      const { candidates, problem } = this.expectedAt(reply.mutationSeq - 1n)
      const problems = candidates.map((state) => wrongChange(requested.operation, reply, state))
      return problems.includes(undefined) ? undefined : (problems[0] ?? problem ?? "unknown")
    })
  }

  /**
   * The volume says that nothing changed. The request and the state it met have to agree. A receipt
   * is answered with the number it was given at first, and anything else with the last change.
   */
  private checkUnchanged(requested: RequestedOperation, reply: OperationReply): void {
    const { operation, after } = requested
    const isReceipt = operation.kind !== OperationKind.MUTATION
    if (!isReceipt && reply.mutationSeq < after) {
      const detail = `nothing changed at ${reply.mutationSeq}, but ${after} was answered before`
      return this.report(DiskProperty.REPLIES, detail)
    }
    this.check(requested, (last) => {
      const states = isReceipt
        ? Array.from(this.statesSince(after, false, last))
        : this.expectedAt(reply.mutationSeq).candidates
      const problems = states.map((state) => lostChange(operation, reply, state))
      if (problems.includes(undefined)) return undefined
      return problems[0] ?? `there was no change ${reply.mutationSeq} yet`
    })
  }

  /**
   * Report the problem `find` answers, once every request that overlapped with `requested` is
   * answered too. Until then the answer may be right because of a change that has no number yet.
   *
   * Known gap: a change that was only requested after this answer can excuse it. While another
   * request waits, "nothing changed" for a file that is there, or `ENOENT` for it, passes if the file
   * is removed before the wait ends. Whoever reuses this has to close the gap first: keep to the
   * changes that were requested before the answer.
   */
  private check(
    requested: RequestedOperation | undefined,
    find: (last: bigint) => string | undefined,
    property: DiskProperty = DiskProperty.REPLIES,
  ): void {
    const overlapped = Array.from(this.underWay).filter((other) => other !== requested)
    const run = (last: bigint): void => {
      const problem = find(last)
      if (problem) this.report(property, problem)
    }
    if (overlapped.length === 0) return run(this.highest)
    const latest = this.highest
    this.waiting = this.waiting.concat({
      overlapped,
      unanswered: new Set(overlapped),
      run: (last) => run(last > latest ? last : latest),
    })
  }

  /** The caller of `requested` waits no longer, so what waited for its number may go on. */
  private leave(requested: RequestedOperation): void {
    this.underWay.delete(requested)
    for (const { unanswered } of this.waiting) unanswered.delete(requested)
    const ready = this.waiting.filter(({ unanswered }) => unanswered.size === 0)
    if (ready.length === 0) return
    this.waiting = this.waiting.filter(({ unanswered }) => unanswered.size > 0)
    for (const { run, overlapped } of ready) run(this.lastOf(overlapped))
  }

  /** The last change that one of `requests` made, or may have made if it has no number. */
  private lastOf(requests: readonly RequestedOperation[]): bigint {
    const open = requests.filter((request) => this.unanswered.has(request)).length
    return open > 0 ? this.highest + BigInt(open) : lastAnswer(requests)
  }

  /**
   * No answer will come anymore. What still waits for one is checked against every change that the
   * unanswered requests may have made, unless there are too many to try.
   */
  ended(): void {
    const { waiting } = this
    this.waiting = []
    for (const { run, overlapped } of waiting) {
      try {
        run(this.lastOf(overlapped))
      } catch (error) {
        if (!(error instanceof TooManyExplanations)) throw error
      }
    }
  }

  /**
   * The request failed with `error`. `mayHaveLanded` when its root was already on its way to the
   * disk, so that a crash may still show it.
   */
  refuse(requested: RequestedOperation, error: unknown, mayHaveLanded = false): void {
    const { operation, after, faultsBefore, wasBack, saved } = requested
    if (!mayHaveLanded) this.unanswered.delete(requested)
    this.leave(requested)
    const name = `a ${nameOfOperation(operation)}`
    const errno = errnoOf(error)
    if (errno === undefined) return this.blameDisk(error, name, faultsBefore)
    if (this.mayFailWith(errno, faultsBefore)) return
    const problem = `${name} got "${String(error)}" for no reason`
    if (wasBack) return this.report(DiskProperty.REFUSALS, problem)
    if (UNMET_EXPECTATIONS.has(errno) && hasExpectation(operation)) return
    const met = { saved, held: this.open.stillKept(requested.held) }
    const find = (last: bigint): string | undefined => {
      for (const state of this.statesSince(after, false, last)) {
        if (mayRefuse(operation, errno, state, met)) return undefined
      }
      return problem
    }
    this.check(requested, find, DiskProperty.REFUSALS)
  }

  /**
   * Whether the disk gave cause for an error with this number, by a fault after `faultsBefore`
   * others or by losing a root. The volume tries again after any other fault.
   */
  mayFailWith(errno: number, faultsBefore: number): boolean {
    if (this.faults.includes(errno, faultsBefore)) return true
    if (errno === Errno.ENOSPC) return this.mayBeFull()
    return errno === Errno.EIO && this.isBroken
  }

  /** How much fits is not known, but the smallest volume here has room for one change. */
  private mayBeFull(): boolean {
    if (this.isBack) return false
    const isUntouched = this.highest === 0n && this.unanswered.size === 0
    return this.wasFull || (this.isLimited && !isUntouched)
  }

  /** The same for a read. It needs no room, and still works after a root was lost. */
  mayFailRead(errno: number, faultsBefore: number): boolean {
    return errno === Errno.EIO && this.faults.includes(errno, faultsBefore)
  }

  /** Reading inode `ino` failed. It can only be missing once its last name is gone. */
  blameRead(error: unknown, ino: bigint, asked: Moment): void {
    const { after, faultsBefore, wasBack } = asked
    const errno = errnoOf(error)
    if (errno !== undefined && this.mayFailRead(errno, faultsBefore)) return
    const held = this.open.stillKept(asked.held)
    const find = (last: bigint): string | undefined => {
      for (const state of this.statesSince(after, wasBack, last)) {
        if (errno === Errno.ENOENT && isGone(state, ino, held)) return undefined
      }
      return `reading inode ${ino} got "${String(error)}" for no reason`
    }
    this.check(undefined, find, DiskProperty.REFUSALS)
  }

  /** What a read says of inode `ino` has to be true at some moment since it was `asked`. */
  checkRead(ino: bigint, facts: NodeFacts, asked: Moment): void {
    this.checkSeen(ino, asked, (state) => {
      const known = state.facts(ino)
      return known ? compareFacts(known, facts) : "it is gone"
    })
    this.learn(asked, (state) => state.learn(facts))
  }

  /** What was read is so until something changes, and later answers and the disk have to fit it. */
  private learn(asked: Moment, tell: (state: VolumeModel) => void): void {
    if (this.underWay.size > 0 || this.isBroken || asked.after !== this.highest) return
    const { candidates } = this.expectedAt(this.highest)
    if (candidates.length === 1) tell(candidates[0]!)
  }

  /** The same for the names in a directory. */
  checkListing(ino: bigint, entries: readonly DirectoryEntry[], asked: Moment): void {
    this.checkSeen(ino, asked, (state) => {
      const known = state.entriesOf(ino)
      if (known?.size !== entries.length) return `${entries.length} names, not ${known?.size}`
      // A name that is listed twice would hide one that is missing.
      const rest = new Map(known)
      const wrong = entries.find(({ name, ino: inode, kind }) => {
        const entry = rest.get(bytesToKey(name))
        rest.delete(bytesToKey(name))
        const isIt = entry?.kind === kind && typeof inode === "bigint"
        return !isIt || (entry.ino ?? inode) !== inode
      })
      return wrong && `${bytesToKey(wrong.name)} is no ${wrong.kind} with inode ${wrong.ino}`
    })
  }

  /** The same for one name in a directory, and for the version it has. */
  checkLookup(
    parent: bigint,
    name: string,
    found: { readonly facts: NodeFacts; readonly version: string } | undefined,
    asked: Moment,
  ): void {
    this.checkSeen(parent, asked, (state) => {
      const entry = state.entriesOf(parent)?.get(name)
      if (!entry || !found) return !entry === !found ? undefined : `${name} is not as it was found`
      const known = entry.ino === undefined ? undefined : state.facts(entry.ino)
      const problem = known && compareFacts(known, found.facts)
      if (problem) return `${name}: ${problem}`
      const version = state.facts(parent)?.nameVersions?.get(name)
      return version === undefined || version === found.version
        ? undefined
        : `${name} is ${version}`
    })
    if (!found) return
    this.learn(asked, (state) => {
      state.learn(found.facts)
      state.learnName(parent, name, found.version)
    })
  }

  private checkSeen(
    ino: bigint,
    { after, wasBack }: Moment,
    problemIn: (state: VolumeModel) => string | undefined,
  ): void {
    this.check(undefined, (last) => {
      const states = Array.from(this.statesSince(after, wasBack, last))
      const problems = states.map(problemIn)
      if (problems.includes(undefined)) return undefined
      return `what was read of inode ${ino} is wrong: ${problems[0]}`
    })
  }

  /**
   * A caller got `error` for `what`, which only the disk can stand in the way of. It must have
   * given cause by a fault after `faultsBefore` others.
   */
  blameDisk(error: unknown, what: string, faultsBefore: number): void {
    const errno = errnoOf(error)
    if (errno === undefined) {
      this.report(DiskProperty.REFUSALS, `${what} broke down with "${String(error)}"`)
      return
    }
    if (this.mayFailWith(errno, faultsBefore)) return
    const detail = `${what} got "${String(error)}", but the disk did not fail`
    this.report(DiskProperty.REFUSALS, detail)
  }

  /**
   * The volume is mounted, so the roots published so far are durable. `isLimited` when it was
   * given less room than the work may need.
   */
  opened(commit: bigint, isLimited = false, volume?: VolumeId): void {
    this.isLimited = isLimited
    this.volume = volume
    const newest = Array.from(this.landedRoots.keys()).at(-1)
    if (commit !== newest) {
      const detail = `the volume opened at commit ${commit}, but the disk holds ${newest}`
      this.report(DiskProperty.REPLIES, detail)
    }
    this.claim({ commit, throughMutation: this.floor })
  }

  /**
   * Whether a receipt can be true: it is about this volume, and the commit it names is on the disk
   * and reaches as far as the receipt says. `isWhole` when it stands for everything in the commit.
   */
  checkReceipt(receipt: GivenReceipt, isWhole = false): void {
    const { commit, throughMutation } = receipt
    this.checkVolume(receipt)
    const landed = this.landedRoots.get(commit)
    if (landed === undefined) {
      const detail = `the receipt names commit ${commit}, which is not on the disk`
      return this.report(DiskProperty.SYNC_LOST, detail)
    }
    if (isWhole ? throughMutation === landed : throughMutation <= landed) return
    const detail = `the receipt says that commit ${commit} covers ${throughMutation}, not ${landed}`
    this.report(DiskProperty.SYNC_COVERAGE, detail)
  }

  /**
   * The same for a publication that nobody waits for. Its receipt names its own change, and the
   * commit that the disk held then.
   */
  checkVisibleReceipt(
    receipt: GivenReceipt,
    mutationSeq: bigint,
    { savedCommit }: RequestedOperation,
  ): void {
    const { commit, throughMutation } = receipt
    this.checkVolume(receipt)
    const isHeld = commit >= savedCommit && this.landedRoots.has(commit)
    if (throughMutation === mutationSeq && isHeld) return
    const detail = `the receipt of change ${mutationSeq} names commit ${commit} and ${throughMutation}`
    this.report(DiskProperty.SYNC_COVERAGE, detail)
  }

  private checkVolume({ kind, volume }: GivenReceipt): void {
    if (kind === DURABLE && (this.volume === undefined || volume === this.volume)) return
    this.report(DiskProperty.SYNC_COVERAGE, `the receipt is ${kind} and about volume ${volume}`)
  }

  /** Whether `commit` is on the disk, and holds change `mutationSeq`. */
  reaches(commit: bigint, mutationSeq: bigint): boolean {
    const landed = this.landedRoots.get(commit)
    return landed !== undefined && mutationSeq <= landed
  }

  /** The history as it is now, for a check that takes its time while the volume goes on. */
  snapshot(): DiskHistory {
    const copy = new DiskHistory(this.base, this.floor, this.claimed)
    copy.highest = this.highest
    copy.found.push(...this.found)
    for (const [seq, requested] of this.answered) copy.answered.set(seq, requested)
    for (const [commit, root] of this.published) copy.published.set(commit, root)
    for (const [commit, change] of this.landedRoots) copy.landedRoots.set(commit, change)
    for (const requested of this.unanswered) copy.unanswered.add(requested)
    copy.known = this.known
    return copy
  }

  /**
   * `answeredBefore` is the last change the receipt has to cover: `highestAnswered` when the caller
   * asked for a sync, or its own change.
   */
  acknowledge(receipt: Acknowledgement, answeredBefore = 0n): void {
    const { throughMutation } = receipt
    this.claim(receipt)
    this.fold()
    if (throughMutation >= answeredBefore) return
    const detail = `the receipt covers ${throughMutation}, but ${answeredBefore} was answered before`
    this.report(DiskProperty.SYNC_COVERAGE, detail)
    this.claim({ commit: receipt.commit, throughMutation: answeredBefore })
  }

  /** What is promised now. Later replies do not change the answer. */
  durabilityClaim(): DurabilityClaim {
    return this.claimed
  }

  publishedRoot(commitSequence: bigint): PublishedRoot | undefined {
    return this.published.get(commitSequence)
  }

  /**
   * Every state from change `mutationSeq` through `last`, with what an unanswered change may have
   * done. A volume that lost a root goes back to the last one that landed, and still answers reads.
   * That state is all there is for a request that came after it (`wasBack`).
   */
  *statesSince(
    mutationSeq: bigint,
    wasBack = false,
    last = this.unanswered.size > 0 ? this.highest + 1n : this.highest,
  ): Iterable<VolumeModel> {
    if (mutationSeq < this.floor) throw new Error(`The state at change ${mutationSeq} is forgotten`)
    if (!wasBack) {
      for (let seq = mutationSeq; seq <= last; seq++) yield* this.expectedAt(seq).candidates
    }
    if (this.isBroken) yield* this.expectedAt(this.landed).candidates
  }

  /** Whether a volume without a request under way may hold just the changes up to this one. */
  mayRestAt(mutationSeq: bigint): boolean {
    if (this.isBroken && mutationSeq === this.landed) return true
    return mutationSeq === this.highest && !this.isBack
  }

  /** The states that explain the changes up to `mutationSeq`. */
  expectedAt(mutationSeq: bigint): ExpectedPrefix {
    if (mutationSeq < this.floor) {
      return { candidates: [], problem: `change ${mutationSeq} is older than this mount` }
    }
    const from = this.knownUpTo(mutationSeq)
    if (from.seq === mutationSeq) return { candidates: [from.state] }
    const gaps: bigint[] = []
    for (let seq = from.seq + 1n; seq <= mutationSeq; seq++) {
      if (!this.answered.has(seq)) gaps.push(seq)
    }
    if (gaps.length > this.unanswered.size) {
      return { candidates: [], problem: `nothing was asked that could be change ${gaps[0]}` }
    }
    const candidates: VolumeModel[] = []
    let problem: string | undefined
    for (const filled of arrangements(gaps, Array.from(this.unanswered))) {
      try {
        candidates.push(this.replay(from, mutationSeq, filled))
      } catch (error) {
        if (!(error instanceof ImpossibleOperation)) throw error
        problem = error.message
      }
    }
    return candidates.length > 0 ? { candidates } : { candidates, problem }
  }

  /** The latest state up to `mutationSeq` that follows from answered changes alone. */
  private knownUpTo(mutationSeq: bigint): KnownState {
    const base = { seq: this.floor, state: this.base }
    const known = this.known && this.known.seq >= this.floor ? this.known : base
    if (known.seq > mutationSeq) return base
    let { seq } = known
    while (seq < mutationSeq && this.answered.has(seq + 1n)) seq += 1n
    if (seq === known.seq) return known
    try {
      this.known = { seq, state: this.replay(known, seq, new Map()) }
    } catch (error) {
      // An impossible answer has to be found by whoever asks for the state after it.
      if (error instanceof ImpossibleOperation) return known
      throw error
    }
    return this.known
  }

  /**
   * The history of the next mount, which starts from the root a crash left. Changes after it are
   * gone, so their numbers may be used again.
   */
  recovered(state: VolumeModel, root: PublishedRoot): DiskHistory {
    const base = state.clone()
    base.dropUnlinked()
    const { commitSequence: commit, mutationSeq: throughMutation } = root
    const durable = { commit, throughMutation, formatted: true }
    const earlierRoots = Array.from(this.landedRoots).filter(([earlier]) => earlier < commit)
    return new DiskHistory(base, throughMutation, durable, earlierRoots)
  }

  /** No later crash may show less than what was promised, so a long run can forget those steps. */
  private fold(): void {
    const { throughMutation } = this.claimed
    if (throughMutation - this.floor < FOLD_AFTER) return
    // The answer to come is checked against the states since it was asked for.
    if (this.unanswered.size > 0 || this.waiting.length > 0) return
    for (let seq = this.floor + 1n; seq <= throughMutation; seq++) {
      if (!this.answered.has(seq)) return
    }
    const [state] = this.expectedAt(throughMutation).candidates
    if (!state) return
    this.base = state
    for (let seq = this.floor + 1n; seq <= throughMutation; seq++) this.answered.delete(seq)
    this.floor = throughMutation
  }

  private replay(
    from: KnownState,
    mutationSeq: bigint,
    filled: ReadonlyMap<bigint, RequestedOperation>,
  ): VolumeModel {
    const model = from.state.clone()
    for (let seq = from.seq + 1n; seq <= mutationSeq; seq++) {
      const { operation, reply } = (this.answered.get(seq) ?? filled.get(seq))!
      model.apply(operation, seq, reply)
    }
    return model
  }

  private claim({ commit, throughMutation }: Acknowledgement): void {
    const now = this.claimed
    const isMore = commit > now.commit || throughMutation > now.throughMutation || !now.formatted
    if (!isMore) return
    this.claimed = {
      commit: commit > now.commit ? commit : now.commit,
      throughMutation:
        throughMutation > now.throughMutation ? throughMutation : now.throughMutation,
      formatted: true,
    }
    this.onPromise?.()
  }

  /** Add a promise that the running volume broke. */
  report(property: DiskProperty, detail: string): void {
    this.found.push({ property, phase: CheckPhase.LIVE, detail })
  }
}

/**
 * After a crash the history still runs the code of the mount it began with. The errors of the
 * volume that runs now are of another class with the same name.
 */
function errnoOf(error: unknown): number | undefined {
  if (!(error instanceof Error) || !("errno" in error)) return undefined
  return typeof error.errno === "number" ? error.errno : undefined
}

/** The caller asked for a certain version of what it changes, which the model does not know. */
function hasExpectation(operation: DiskOperation): boolean {
  if (operation.kind !== OperationKind.MUTATION) {
    return operation.isConditional && operation.expects === undefined
  }
  return Object.entries(operation.tx).some(
    ([field, value]) => field.startsWith("expect") && value !== undefined,
  )
}

/** A change that needs no more room, so that a volume that cannot save still takes it. */
function isFreeing(operation: DiskOperation): boolean {
  if (operation.kind !== OperationKind.MUTATION) return false
  const { tx } = operation
  return FREEING_MUTATIONS.has(tx.kind) || (tx.kind === MutationKind.TRUNCATE && tx.size === 0n)
}

/** The last change that one of `requests` was answered with. */
function lastAnswer(requests: readonly RequestedOperation[]): bigint {
  return requests.reduce((last, { reply }) => {
    const seq = reply?.mutationSeq ?? 0n
    return seq > last ? seq : last
  }, 0n)
}

/** Every way to put unanswered requests into the gaps, each request at most once. */
function arrangements(
  gaps: readonly bigint[],
  requests: readonly RequestedOperation[],
): readonly ReadonlyMap<bigint, RequestedOperation>[] {
  let partial: ReadonlyMap<bigint, RequestedOperation>[] = [new Map()]
  for (const gap of gaps) {
    partial = partial.flatMap((filled) => {
      const used = new Set(filled.values())
      const free = requests.filter((request) => !used.has(request))
      return free.map((request) => new Map(filled).set(gap, request))
    })
    if (partial.length > MAX_CANDIDATES) {
      throw new TooManyExplanations(`Too many unanswered requests to tell what change ${gap} was`)
    }
  }
  return partial
}
