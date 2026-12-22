import { Errno } from "../../../../vfs/errno.js"
import { MutationKind } from "../../../../vfs/types.js"
import { DiskFaultKind } from "./disk-steps.js"
import { ImpossibleOperation, VolumeModel } from "./model.js"
import {
  OperationKind,
  nameOfOperation,
  type DiskOperation,
  type OperationReply,
} from "./operations.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import { lostChange, malformedReply, reasonToRefuse } from "./replies.js"
import type { PublishedRoot, StepDiskOptions } from "./step-disk.js"

/** An operation the volume was asked for. */
export interface RequestedOperation {
  readonly operation: DiskOperation
  /** The highest change number a caller knew when it asked. */
  readonly after: bigint
  /** Only a later fault of the disk is a reason to refuse it. */
  readonly faultsBefore: number
  reply?: OperationReply
}

/** What a volume may only answer when the disk below it failed or ran out of room. */
const DISK_ERRORS: ReadonlySet<number> = new Set([Errno.EIO, Errno.EROFS, Errno.ENOSPC])

/** What a request gets that only applies to a certain version of what it changes. */
const UNMET_EXPECTATIONS: ReadonlySet<number> = new Set([Errno.ESTALE, Errno.EEXIST, Errno.EAGAIN])

/** A sync, or a durable publication, that told its caller the data is safe. */
export interface Acknowledgement {
  readonly commit: bigint
  readonly throughMutation: bigint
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

/** Which request a change came from cannot be told: too many explanations are left. */
class TooManyExplanations extends Error {}

/** Unanswered requests that could fill the same gap multiply; a run with more is not checkable. */
const MAX_CANDIDATES = 256
/** A read that overlapped more changes than this is not worth a state for each. */
const MOST_OVERLAPPED = 12n
/** Changes to keep before folding the promised ones into the base state. */
const FOLD_AFTER = 128n
/** Promised changes that are not folded yet, since a request under way may have met them. */
const KEPT = 32n

/**
 * Everything one mount of a volume was asked and answered, as plain data. It resolves a prefix when
 * a check asks for it: a durable publication reaches the disk before its caller hears its number.
 */
export class DiskHistory {
  private readonly answered = new Map<bigint, RequestedOperation>()
  private readonly unanswered = new Set<RequestedOperation>()
  private readonly published = new Map<bigint, PublishedRoot>()
  private readonly found: Violation[] = []
  private highest: bigint
  private claimed: DurabilityClaim
  /** The last change that a durable root covers. */
  private landed: bigint
  private faults = 0
  private faultsAtSave = 0
  private isBroken = false
  /** Errors that say EIO about the state of a file, and nothing about the disk. */
  private readonly aboutPending = new WeakSet<Error>()
  private mayBeFull = false
  /** Hears each time more is promised, before whoever got the promise can use it. */
  onPromise: (() => void) | undefined
  /** Hears of each answer while the state is still the one it was given in. */
  onAnswer: ((operation: DiskOperation, reply: OperationReply) => void) | undefined

  /** What the disk below has to report. */
  readonly diskEvents: StepDiskOptions = {
    onPublish: (root) => this.published.set(root.commitSequence, root),
    onLanded: ({ mutationSeq }) => {
      this.landed = mutationSeq
      this.faultsAtSave = this.faults
    },
    onRootFailed: () => (this.isBroken = true),
    onLost: () => (this.isBroken = true),
    onFault: (fault) => {
      this.faults++
      // The volume remembers that there was no room left.
      if (fault === DiskFaultKind.QUOTA) this.mayBeFull = true
    },
  }

  /** `base` is the state at change `floor`, which every later state builds on. */
  constructor(
    private base = new VolumeModel(),
    private floor = 0n,
    durable: DurabilityClaim = { commit: 0n, throughMutation: 0n, formatted: false },
  ) {
    this.highest = floor
    this.landed = floor
    this.claimed = durable
  }

  /** The highest change number a caller was told. */
  get highestAnswered(): bigint {
    return this.highest
  }

  /** The last change that commit `commitSequence`, which this mount made or found, covers. */
  savedThrough(commitSequence: bigint): bigint {
    return this.published.get(commitSequence)?.mutationSeq ?? this.floor
  }

  /** How often the disk has failed since the mount began. */
  get faultCount(): number {
    return this.faults
  }

  /**
   * How often it had when a root last landed. While its changes cannot be saved, a volume refuses
   * to take more, without another try for each. A sync and a read always try for themselves.
   */
  get faultCountAtSave(): number {
    return this.faultsAtSave
  }

  /** Whether a root failed to reach the disk, or the disk is gone. The volume saves nothing more. */
  get hasLostRoot(): boolean {
    return this.isBroken
  }

  /** What went wrong while the volume ran, apart from any crash. */
  get violations(): readonly Violation[] {
    return this.found
  }

  /** Call before the volume sees the request, so that a crash inside it knows of it. */
  request(operation: DiskOperation): RequestedOperation {
    const { highest: after, faultsAtSave: faultsBefore } = this
    const requested: RequestedOperation = { operation, after, faultsBefore }
    this.unanswered.add(requested)
    return requested
  }

  /** The volume wants to be asked again later, and did nothing yet. */
  withdraw(requested: RequestedOperation): void {
    this.unanswered.delete(requested)
  }

  answer(requested: RequestedOperation, reply: OperationReply): void {
    const { operation } = requested
    this.unanswered.delete(requested)
    this.onAnswer?.(operation, reply)
    const malformed = malformedReply(operation, reply)
    if (malformed) this.report(DiskProperty.REPLIES, malformed)
    if (reply.unchanged) return this.checkUnchanged(operation, reply)
    if (this.answered.has(reply.mutationSeq) || reply.mutationSeq <= this.floor) {
      this.report(DiskProperty.REPLIES, `change ${reply.mutationSeq} was answered twice`)
      return
    }
    requested.reply = reply
    this.answered.set(reply.mutationSeq, requested)
    if (reply.mutationSeq > this.highest) this.highest = reply.mutationSeq
  }

  /** The volume says that nothing changed. The request and the state it met have to agree. */
  private checkUnchanged(operation: DiskOperation, reply: OperationReply): void {
    // A receipt is answered with the number it was given at first, perhaps before this mount.
    const at = reply.mutationSeq > this.floor ? reply.mutationSeq : this.floor
    const { candidates, problem } = this.expectedAt(at)
    const problems = candidates.map((state) => lostChange(operation, reply, state))
    if (problems.includes(undefined)) return
    this.report(DiskProperty.REPLIES, problems[0] ?? problem ?? "unknown")
  }

  /**
   * The request failed with `error`. `mayHaveLanded` when its root was already on its way to the
   * disk, so that a crash may still show it.
   */
  refuse(requested: RequestedOperation, error: unknown, mayHaveLanded = false): void {
    if (!mayHaveLanded) this.unanswered.delete(requested)
    const { operation, after, faultsBefore } = requested
    const errno = errnoOf(error)
    if (errno === Errno.EIO && this.metPendingFile(operation, after)) {
      this.aboutPending.add(error as Error)
      return
    }
    const name = `a ${nameOfOperation(operation)}`
    this.blameDisk(error, name, faultsBefore)
    if (errno === undefined || DISK_ERRORS.has(errno)) return
    if (UNMET_EXPECTATIONS.has(errno) && hasExpectation(operation)) return
    // What another caller changes meanwhile may be the reason, but has no number yet.
    if (this.unanswered.size > 0) return
    for (const state of this.statesSince(after)) if (reasonToRefuse(operation, state)) return
    this.report(DiskProperty.REFUSALS, `${name} got "${String(error)}" for no reason`)
  }

  /** Whether `operation` was about the bytes of a file that did not have them yet. */
  private metPendingFile(operation: DiskOperation, after: bigint): boolean {
    if (operation.kind !== OperationKind.MUTATION) return false
    const { tx } = operation
    if (tx.kind !== MutationKind.WRITE && tx.kind !== MutationKind.TRUNCATE) return false
    for (const state of this.statesSince(after)) if (state.waitsForBytes(tx.inode)) return true
    return false
  }

  /**
   * Whether the disk gave cause for an error with this number, by a fault after `faultsBefore`
   * others or by losing a root. The volume tries again after any other fault.
   */
  mayFailWith(errno: number, faultsBefore: number): boolean {
    if (!DISK_ERRORS.has(errno)) return false
    if (this.isBroken || this.faults > faultsBefore) return true
    return errno === Errno.ENOSPC && this.mayBeFull
  }

  /**
   * A caller got `error` for `what`. If it speaks of the disk, the disk must have given cause by
   * a fault after `faultsBefore` others.
   */
  blameDisk(error: unknown, what: string, faultsBefore: number): void {
    const errno = errnoOf(error)
    if (this.aboutPending.has(error as Error)) return
    if (errno === undefined) {
      this.report(DiskProperty.REFUSALS, `${what} broke down with "${String(error)}"`)
      return
    }
    if (!DISK_ERRORS.has(errno) || this.mayFailWith(errno, faultsBefore)) return
    const detail = `${what} got "${String(error)}", but the disk did not fail`
    this.report(DiskProperty.REFUSALS, detail)
  }

  /**
   * The volume is mounted, so the roots published so far are durable. `mayBeFull` when it was
   * given less room than the work may need.
   */
  opened(commit: bigint, mayBeFull = false): void {
    this.mayBeFull = mayBeFull
    this.claim({ commit, throughMutation: this.floor })
  }

  /** The history as it is now, for a check that takes its time while the volume goes on. */
  snapshot(): DiskHistory {
    const copy = new DiskHistory(this.base, this.floor, this.claimed)
    copy.highest = this.highest
    copy.found.push(...this.found)
    for (const [seq, requested] of this.answered) copy.answered.set(seq, requested)
    for (const [commit, root] of this.published) copy.published.set(commit, root)
    for (const requested of this.unanswered) copy.unanswered.add(requested)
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
   * Every state from change `mutationSeq` on, with what an unanswered change may have done. A
   * volume that lost a root goes back to the last one that landed, and still answers reads.
   */
  *statesSince(mutationSeq: bigint): Iterable<VolumeModel> {
    if (mutationSeq < this.floor) throw new Error(`The state at change ${mutationSeq} is forgotten`)
    const last = this.unanswered.size > 0 ? this.highest + 1n : this.highest
    for (let seq = mutationSeq; seq <= last; seq++) yield* this.expectedAt(seq).candidates
    if (this.isBroken) yield* this.expectedAt(this.landed).candidates
  }

  /** Whether a volume without a request under way may hold just the changes up to this one. */
  mayRestAt(mutationSeq: bigint): boolean {
    return mutationSeq === this.highest || (this.isBroken && mutationSeq === this.landed)
  }

  /** The states that explain the changes up to `mutationSeq`. */
  expectedAt(mutationSeq: bigint): ExpectedPrefix {
    if (mutationSeq < this.floor) {
      return { candidates: [], problem: `change ${mutationSeq} is older than this mount` }
    }
    const gaps: bigint[] = []
    for (let seq = this.floor + 1n; seq <= mutationSeq; seq++) {
      if (!this.answered.has(seq)) gaps.push(seq)
    }
    if (gaps.length > this.unanswered.size) {
      return { candidates: [], problem: `nothing was asked that could be change ${gaps[0]}` }
    }
    const candidates: VolumeModel[] = []
    let problem: string | undefined
    for (const filled of arrangements(gaps, Array.from(this.unanswered))) {
      try {
        candidates.push(this.replay(mutationSeq, filled))
      } catch (error) {
        if (!(error instanceof ImpossibleOperation)) throw error
        problem = error.message
      }
    }
    return candidates.length > 0 ? { candidates } : { candidates, problem }
  }

  /** Every state from change `from` through change `through`. Empty when there is too much to tell. */
  statesBetween(from: bigint, through: bigint): readonly VolumeModel[] {
    if (through - from > MOST_OVERLAPPED) return []
    const states: VolumeModel[] = []
    try {
      for (let seq = from; seq <= through; seq++) states.push(...this.expectedAt(seq).candidates)
    } catch (error) {
      if (error instanceof TooManyExplanations) return []
      throw error
    }
    return states
  }

  /**
   * The history of the next mount, which starts from the root a crash left. Changes after it are
   * gone, so their numbers may be used again.
   */
  recovered(state: VolumeModel, root: PublishedRoot): DiskHistory {
    const base = state.clone()
    base.dropUnlinked()
    return new DiskHistory(base, root.mutationSeq, {
      commit: root.commitSequence,
      throughMutation: root.mutationSeq,
      formatted: true,
    })
  }

  /** No later crash may show less than what was promised, so a long run can forget those steps. */
  private fold(): void {
    let last = this.claimed.throughMutation - KEPT
    // Each answer to come is checked against the states since it was asked for.
    for (const { after } of this.unanswered) if (after < last) last = after
    if (last - this.floor < FOLD_AFTER) return
    for (let seq = this.floor + 1n; seq <= last; seq++) if (!this.answered.has(seq)) return
    const [state] = this.expectedAt(last).candidates
    if (!state) return
    this.base = state
    for (let seq = this.floor + 1n; seq <= last; seq++) this.answered.delete(seq)
    this.floor = last
  }

  private replay(
    mutationSeq: bigint,
    filled: ReadonlyMap<bigint, RequestedOperation>,
  ): VolumeModel {
    const model = this.base.clone()
    for (let seq = this.floor + 1n; seq <= mutationSeq; seq++) {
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

  /** A promise the running volume broke. */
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
  if (operation.kind !== OperationKind.MUTATION) return operation.isConditional
  return Object.entries(operation.tx).some(
    ([field, value]) => field.startsWith("expect") && value !== undefined,
  )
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
