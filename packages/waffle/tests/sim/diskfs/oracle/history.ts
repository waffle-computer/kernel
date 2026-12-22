import { ImpossibleOperation, VolumeModel } from "./model.js"
import { OperationKind, type DiskOperation, type OperationReply } from "./operations.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import type { PublishedRoot } from "./step-disk.js"

/** An operation the volume was asked for. */
export interface RequestedOperation {
  readonly operation: DiskOperation
  reply?: OperationReply
}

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

  /** `base` is the state at change `floor`, which every later state builds on. */
  constructor(
    private base = new VolumeModel(),
    private floor = 0n,
    durable: DurabilityClaim = { commit: 0n, throughMutation: 0n, formatted: false },
  ) {
    this.highest = floor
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

  /** The change that operation `opId` made, once it was answered. */
  answeredAs(opId: string): Pick<OperationReply, "mutationSeq" | "ino"> | undefined {
    for (const { operation, reply } of this.answered.values()) {
      if (operation.kind !== OperationKind.MUTATION && operation.opId === opId) return reply
    }
    const receipt = this.base.expectedReceipts().get(opId)
    return receipt && { mutationSeq: receipt.mutationSeq, ino: receipt.targetIno }
  }

  /** What went wrong while the volume ran, apart from any crash. */
  get violations(): readonly Violation[] {
    return this.found
  }

  /** Call before the volume sees the request, so that a crash inside it knows of it. */
  request(operation: DiskOperation): RequestedOperation {
    const requested: RequestedOperation = { operation }
    this.unanswered.add(requested)
    return requested
  }

  answer(requested: RequestedOperation, reply: OperationReply): void {
    this.unanswered.delete(requested)
    if (reply.unchanged) return
    if (this.answered.has(reply.mutationSeq) || reply.mutationSeq <= this.floor) {
      this.report(DiskProperty.REPLIES, `change ${reply.mutationSeq} was answered twice`)
      return
    }
    requested.reply = reply
    this.answered.set(reply.mutationSeq, requested)
    if (reply.mutationSeq > this.highest) this.highest = reply.mutationSeq
  }

  /**
   * The request failed. `mayHaveLanded` when its root was already on its way to the disk, so that
   * a crash may still show it.
   */
  refuse(requested: RequestedOperation, mayHaveLanded: boolean): void {
    if (!mayHaveLanded) this.unanswered.delete(requested)
  }

  /** The volume hands a root to the disk. Fits `StepDiskOptions.onPublish`. */
  readonly publish = (root: PublishedRoot): void => {
    this.published.set(root.commitSequence, root)
  }

  /** The volume is mounted, so the roots published so far are durable. */
  opened(commit: bigint): void {
    this.claim({ commit, throughMutation: this.floor })
  }

  /** `answeredBefore` is `highestAnswered` when the caller asked for the sync. */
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
    const { throughMutation } = this.claimed
    if (throughMutation - this.floor < FOLD_AFTER) return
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
    this.claimed = {
      commit: commit > now.commit ? commit : now.commit,
      throughMutation:
        throughMutation > now.throughMutation ? throughMutation : now.throughMutation,
      formatted: true,
    }
  }

  /** A promise the running volume broke. */
  report(property: DiskProperty, detail: string): void {
    this.found.push({ property, phase: CheckPhase.LIVE, detail })
  }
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
