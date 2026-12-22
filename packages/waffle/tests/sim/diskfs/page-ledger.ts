import { bytesEqual } from "../../../vfs/bytes.js"
import { Errno } from "../../../vfs/errno.js"
import type { DiskHistory } from "./oracle/history.js"
import type { VolumeModel } from "./oracle/model.js"
import { nameOfOperation, type DiskOperation, type OperationReply } from "./oracle/operations.js"
import { SparseBytes } from "./oracle/sparse-bytes.js"
import {
  PageRequestKind,
  type AskedRequest,
  type OpenRequest,
  type PageAnswer,
  type PageRequest,
  type PageValue,
} from "./page-requests.js"
import { expectedOutcome, type Outcome, type VolumeState } from "./page-rules.js"

/** What a page can rely on, one stable ID each. */
export const PageProperty = {
  /** The volume changes as a page asked, with the page's own bytes, and only once for each request. */
  CHANGES: "page.changes",
  /** Every answer fits the volume at some moment between the request and the answer. */
  ANSWERS: "page.answers",
  /** What a page was told is safe includes everything it was told for. */
  SYNC_COVERAGE: "page.sync-coverage",
} as const
export type PageProperty = (typeof PageProperty)[keyof typeof PageProperty]

/** Hears of every check, also of those that pass. */
export type PageCheck = (
  property: PageProperty,
  holds: boolean,
  cause: string,
  detail?: string,
) => void

/** A change of the volume, and who may have asked for it. */
interface PageChange {
  readonly mutationSeq: bigint
  readonly ino: bigint | undefined
  readonly name: string
  /** Undefined for a request that may have needed more changes than this one. */
  readonly outcomes: ReadonlyMap<Asked, Outcome>
  /** Nobody has to answer for it: one of several steps, or its request failed later. */
  isSettled: boolean
}

/** What the volume never refuses only because its last save failed. */
const TRIES_ITSELF: ReadonlySet<PageRequest["kind"]> = new Set([
  PageRequestKind.SYNC,
  PageRequestKind.READ_FILE,
])

interface Asked {
  readonly request: PageRequest
  /** The last change the volume had answered when the page asked. */
  readonly after: bigint
  /** Only a later fault of the disk is a reason to refuse it. */
  readonly faultsBefore: number
  /** The disk had already lost a root. */
  readonly wasBroken: boolean
}

/** A request that was answered, and that only one of `changes` can explain. */
interface Owner {
  readonly request: PageRequest
  readonly changes: readonly PageChange[]
  /** What the volume held explains the answer without any change of its own. */
  readonly isExplained: boolean
}

/**
 * Compares what the volume was asked to do with what the page asked for. The page writes its
 * requests here before the kernel sees them, so nothing the kernel does to them can stay hidden.
 */
export class PageLedger {
  private readonly underWay = new Set<Asked>()
  /** Every file that an answered open may have been given. */
  private readonly opened = new Map<OpenRequest, readonly bigint[]>()
  /** Since the last moment without a request under way. */
  private changes: PageChange[] = []
  private owners: Owner[] = []

  constructor(
    private readonly history: DiskHistory,
    private readonly check: PageCheck,
  ) {
    history.onAnswer = (operation, reply) => this.changed(operation, reply)
  }

  /** The page is about to send `request`. */
  ask(request: PageRequest): AskedRequest {
    const { highestAnswered: after, faultCount, faultCountAtSave } = this.history
    const faultsBefore = TRIES_ITSELF.has(request.kind) ? faultCount : faultCountAtSave
    const wasBroken = this.history.hasLostRoot
    const asked: Asked = { request: ownBytes(request), after, faultsBefore, wasBroken }
    this.underWay.add(asked)
    return {
      done: (answer) => this.done(asked, answer),
      refused: (errno, message) => this.refused(asked, errno, message),
    }
  }

  /** The volume changed. Somebody must have asked for just that, given what was there before. */
  private changed(operation: DiskOperation, { mutationSeq, ino, unchanged }: OperationReply): void {
    const before = unchanged ? this.history.highestAnswered : mutationSeq - 1n
    const states = this.history.expectedAt(before).candidates.map(stateOf)
    // The history itself reports an answer that no state explains.
    if (states.length === 0) return
    const outcomes = new Map<Asked, Outcome>()
    for (const asked of this.underWay) {
      const outcome = states
        .map((state) => this.outcomeOf(asked, state))
        .find(({ changes }) => changes?.some((wanted) => agrees(wanted, operation)))
      if (outcome) outcomes.set(asked, outcome)
    }
    const name = `change ${mutationSeq}, a ${nameOfOperation(operation)}`
    this.changes.push({ mutationSeq, ino, name, outcomes, isSettled: false })
    const cause = "the volume was changed in a way no page asked for"
    this.check(PageProperty.CHANGES, outcomes.size > 0, cause, name)
  }

  private done(asked: Asked, answer: PageAnswer): void {
    const { request } = asked
    const mine = this.changesOf(asked)
    const changes = mine.filter((change) => {
      const { isStep, value } = change.outcomes.get(asked)!
      if (isStep) change.isSettled = true
      return !isStep && isValue(value, answer.value)
    })
    // Only an open looks the same to the page whether it changed the volume or not.
    const needsState = changes.length === 0 || request.kind === PageRequestKind.OPEN
    const isExplained =
      needsState &&
      this.isExplained(asked, ({ errno, changes: wanted, isOptional, value }) => {
        const isDone = errno === undefined && (!wanted || isOptional === true)
        return isDone && isValue(value, answer.value)
      })
    const cause = `nothing explains the answer to a ${request.kind}`
    const detail = `the page got ${show(answer.value)}`
    const holds = isExplained || changes.length > 0
    this.check(PageProperty.ANSWERS, holds, cause, detail)
    if (holds) this.owners.push({ request, changes, isExplained })
    this.checkReceipt(asked, answer, changes)
    if (request.kind === PageRequestKind.OPEN) this.remember(asked, request, mine)
    this.leave(asked)
  }

  private refused(asked: Asked, errno: number, message: string): void {
    const isDisk = this.history.mayFailWith(errno, asked.faultsBefore)
    // The volume went back while the page's path was followed, so a name on it may be gone.
    const hasVanished = errno === Errno.ENOENT && this.history.hasLostRoot && !asked.wasBroken
    const isFault = isDisk || hasVanished
    // Its change may have been made before the disk failed.
    if (isFault) for (const change of this.changesOf(asked)) change.isSettled = true
    const holds = isFault || this.isExplained(asked, (outcome) => outcome.errno === errno)
    const cause = `a ${asked.request.kind} was refused for no reason`
    this.check(PageProperty.ANSWERS, holds, cause, `the page got "${message}" (${errno})`)
    this.leave(asked)
  }

  /** A page that waits for its data has to get a receipt, and one that covers the data. */
  private checkReceipt(
    { request, after }: Asked,
    { receipt }: PageAnswer,
    changes: readonly PageChange[],
  ): void {
    if (receipt) this.history.acknowledge(receipt)
    const isSync = request.kind === PageRequestKind.SYNC
    if (isSync && request.isUnmounted) {
      this.history.acknowledge({ commit: 0n, throughMutation: after })
      return
    }
    const isDurable = "isDurable" in request && request.isDurable
    if (!isSync && !isDurable) return
    const covers = isSync ? after : (changes[0]?.mutationSeq ?? 0n)
    const holds = receipt !== undefined && receipt.throughMutation >= covers
    const detail = `change ${covers} has to be safe, but the receipt says ${receipt?.throughMutation}`
    const cause = `a ${request.kind} left a change out`
    this.check(PageProperty.SYNC_COVERAGE, holds, cause, detail)
  }

  private remember(asked: Asked, request: OpenRequest, mine: readonly PageChange[]): void {
    const found = Array.from(this.statesOf(asked), (state) => this.outcomeOf(asked, state).ino)
    const inos = found.concat(mine.map(({ ino }) => ino)).filter((ino) => ino !== undefined)
    this.opened.set(request, Array.from(new Set(inos)))
  }

  private changesOf(asked: Asked): readonly PageChange[] {
    return this.changes.filter(({ outcomes }) => outcomes.has(asked))
  }

  private isExplained(asked: Asked, explains: (outcome: Outcome) => boolean): boolean {
    for (const state of this.statesOf(asked)) {
      if (explains(this.outcomeOf(asked, state))) return true
    }
    return false
  }

  /** What the volume held at any moment since the page asked. */
  private *statesOf({ after }: Asked): Iterable<VolumeState> {
    for (const model of this.history.statesSince(after)) yield stateOf(model)
  }

  private outcomeOf({ request }: Asked, state: VolumeState): Outcome {
    return expectedOutcome(request, state, (file) => this.opened.get(file) ?? [])
  }

  /**
   * Once no request is under way, every change must belong to one request, and every request that
   * needed a change must have one to itself. Equal requests may have been served in any order.
   */
  private leave(asked: Asked): void {
    this.underWay.delete(asked)
    if (this.underWay.size > 0) return
    const { changes, owners } = this
    this.changes = []
    this.owners = []
    const needy = owners.filter(({ isExplained }) => !isExplained)
    const idle = unmatched(needy, (owner) => owner.changes)
    const cause = "two requests were answered for one change"
    this.check(PageProperty.CHANGES, idle === undefined, cause, idle && `a ${idle.request.kind}`)
    const unsettled = changes.filter(({ isSettled }) => !isSettled)
    const extra = unmatched(unsettled, (change) =>
      owners.filter((owner) => owner.changes.includes(change)),
    )
    this.check(PageProperty.CHANGES, extra === undefined, "one request changed twice", extra?.name)
  }
}

function stateOf(model: VolumeModel): VolumeState {
  return { model, tree: model.tree() }
}

/** Sending a buffer may take it away from the page. */
function ownBytes(request: PageRequest): PageRequest {
  return "bytes" in request ? { ...request, bytes: new Uint8Array(request.bytes) } : request
}

/** Whether `done` has every field of `wanted`, whatever else it says. */
function agrees(wanted: unknown, done: unknown): boolean {
  if (wanted instanceof Uint8Array) return done instanceof Uint8Array && bytesEqual(wanted, done)
  if (typeof wanted !== "object" || wanted === null) return wanted === done
  if (typeof done !== "object" || done === null) return false
  const fields = done as Readonly<Record<string, unknown>>
  return Object.entries(wanted).every(([field, value]) => agrees(value, fields[field]))
}

function isValue(expected: Outcome["value"], given: PageValue | undefined): boolean {
  // The bytes of a file. After a crash their class is not the one this module knows.
  if (typeof expected !== "object") return expected === given
  if (!(given instanceof Uint8Array) || given.byteLength !== expected.size) return false
  return expected.firstDifference(SparseBytes.of(given)) === undefined
}

function show(value: PageValue | undefined): string {
  if (value === undefined) return "a success"
  return value instanceof Uint8Array ? `${value.byteLength} bytes` : String(value)
}

/** The first of `items` left over when each takes one of its options for itself. */
function unmatched<Item, Option>(
  items: readonly Item[],
  optionsOf: (item: Item) => readonly Option[],
): Item | undefined {
  const takenBy = new Map<Option, Item>()
  const place = (item: Item, tried: Set<Option>): boolean => {
    for (const option of optionsOf(item)) {
      if (tried.has(option)) continue
      tried.add(option)
      const holder = takenBy.get(option)
      if (holder !== undefined && !place(holder, tried)) continue
      takenBy.set(option, item)
      return true
    }
    return false
  }
  return items.find((item) => !place(item, new Set()))
}
