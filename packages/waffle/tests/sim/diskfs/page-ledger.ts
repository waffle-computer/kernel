import { Errno } from "../../../vfs/errno.js"
import { Durability, type DurableReceipt } from "../../../vfs/public/types.js"
import type { EntryVersion } from "../../../vfs/types.js"
import type { DiskHistory, Moment } from "./oracle/history.js"
import { versionIn } from "./oracle/logical-tree.js"
import type { VolumeModel } from "./oracle/model.js"
import { nameOfOperation, type DiskOperation, type OperationReply } from "./oracle/operations.js"
import { agrees, ownCopy } from "./oracle/plain-data.js"
import { SparseBytes } from "./oracle/sparse-bytes.js"
import {
  PageRequestKind,
  type AskedRequest,
  type OpenRequest,
  type PageAnswer,
  type PageRequest,
  type PageValue,
} from "./page-requests.js"
import { expectedOutcome, versionAt, type Outcome, type VolumeState } from "./page-rules.js"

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
  /** What the volume says of the file it published. */
  readonly version: EntryVersion | undefined
  /** Undefined for a request that may have needed more changes than this one. */
  readonly outcomes: ReadonlyMap<Asked, Outcome>
  /** The volume made it earlier, and only answered it again. */
  readonly isRepeated: boolean
  /** Nobody has to answer for it: one of several steps, or its request failed later. */
  isSettled: boolean
}

/** What the receipt of a file that was saved says of it. */
const PUBLISHED: DurableReceipt["effect"] = "published"

/** What stands between the version of a name and those of the links that led to it. */
const LINK_MARK = ">"

/** What the volume never refuses only because its last save failed. */
const TRIES_ITSELF: ReadonlySet<PageRequest["kind"]> = new Set([
  PageRequestKind.SYNC,
  PageRequestKind.READ_FILE,
])

interface Asked extends Moment {
  readonly request: PageRequest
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
  /** Own copies of what the page asked. A write names its file by the request that opened it. */
  private readonly copies = new Map<unknown, unknown>()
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
    const now = this.history.now()
    const { faultCountAtSave } = this.history
    const faultsBefore = TRIES_ITSELF.has(request.kind) ? now.faultsBefore : faultCountAtSave
    const asked: Asked = { ...now, faultsBefore, request: ownCopy(request, this.copies) }
    this.underWay.add(asked)
    const assertUntouched = (): void => {
      const cause = `the bytes of a ${request.kind} were written to`
      this.check(PageProperty.ANSWERS, agrees(asked.request, request), cause)
    }
    return {
      done: (answer) => {
        assertUntouched()
        this.done(asked, answer)
      },
      refused: (errno, message) => {
        assertUntouched()
        this.refused(asked, errno, message)
      },
    }
  }

  /** The volume changed. Somebody must have asked for just that, given what was there before. */
  private changed(operation: DiskOperation, reply: OperationReply): void {
    const { mutationSeq, ino, unchanged, details } = reply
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
    const isRepeated = unchanged === true
    const change = { mutationSeq, ino, name, version: details?.version, outcomes, isRepeated }
    this.changes.push({ ...change, isSettled: false })
    const cause = "the volume was changed in a way no page asked for"
    this.check(PageProperty.CHANGES, outcomes.size > 0, cause, name)
  }

  private done(asked: Asked, answer: PageAnswer): void {
    const { request } = asked
    const mine = this.changesOf(asked)
    const changes = mine.filter((change) => {
      const { isStep, value } = change.outcomes.get(asked)!
      if (isStep) change.isSettled = true
      if (isStep || !isValue(value, answer.value)) return false
      return !isPublication(request) || answer.mutation === change.mutationSeq
    })
    // Only an open looks the same to the page whether it changed the volume or not.
    const needsState = changes.length === 0 || request.kind === PageRequestKind.OPEN
    const isExplained =
      needsState &&
      this.isExplained(asked, ({ errno, changes: wanted, isOptional, value, version }) => {
        const isDone = errno === undefined && (!wanted || isOptional === true)
        // The bytes and the version have to be of the same moment.
        const isVersion = agrees(version ?? {}, partsOf(answer.version))
        return isDone && isVersion && isValue(value, answer.value)
      })
    const cause = `nothing explains the answer to a ${request.kind}`
    const detail = `the page got ${show(answer.value)}`
    const holds = isExplained || changes.length > 0
    this.check(PageProperty.ANSWERS, holds, cause, detail)
    if (holds) this.owners.push({ request, changes, isExplained })
    this.checkReceipt(asked, answer, changes)
    if (changes[0]) this.checkVersion(request, answer, changes[0])
    if (request.kind === PageRequestKind.OPEN) this.remember(asked, request, mine)
    this.leave(asked)
  }

  private refused(asked: Asked, errno: number, message: string): void {
    const isFault = this.isFault(asked, errno)
    // Its change may have been made before the disk failed.
    if (isFault) for (const change of this.changesOf(asked)) change.isSettled = true
    const holds = isFault || this.isExplained(asked, (outcome) => outcome.errno === errno)
    const cause = `a ${asked.request.kind} was refused for no reason`
    this.check(PageProperty.ANSWERS, holds, cause, `the page got "${message}" (${errno})`)
    this.leave(asked)
  }

  /** Whether the disk is reason enough to refuse the request with `errno`. */
  private isFault({ request, faultsBefore, wasBack }: Asked, errno: number): boolean {
    const { history } = this
    if (request.kind === PageRequestKind.READ_FILE && history.mayFailRead(errno, faultsBefore)) {
      return true
    }
    if (request.kind !== PageRequestKind.READ_FILE && history.mayFailWith(errno, faultsBefore)) {
      return true
    }
    // The volume went back while the page's path was followed, so a name on it may be gone.
    const hasPath = "path" in request || "from" in request
    return hasPath && errno === Errno.ENOENT && history.hasLostRoot && !wasBack
  }

  /** A page that waits for its data has to get a receipt, and one that covers the data. */
  private checkReceipt(
    { request, after, wasBack }: Asked,
    { receipt, durability, version }: PageAnswer,
    changes: readonly PageChange[],
  ): void {
    const isSync = request.kind === PageRequestKind.SYNC
    if (receipt) {
      this.history.acknowledge(receipt)
      this.history.checkReceipt(receipt, isSync || changes.some(({ isRepeated }) => !isRepeated))
    }
    const isWanted = isSync || (isPublication(request) && request.isDurable)
    if (isPublication(request)) {
      const wanted = isWanted ? Durability.DURABLE : Durability.VISIBLE
      const cause = "a publication is as safe as another was asked to be"
      this.check(PageProperty.SYNC_COVERAGE, durability === wanted, cause, `it says ${durability}`)
    }
    if (!isWanted) {
      const cause = `a ${request.kind} that nobody waited for got a receipt`
      return this.check(PageProperty.SYNC_COVERAGE, receipt === undefined, cause)
    }
    const covers = isSync ? after : (changes[0]?.mutationSeq ?? 0n)
    const holds = receipt !== undefined && receipt.throughMutation >= covers
    const detail = `change ${covers} has to be safe, but the receipt says ${receipt?.throughMutation}`
    const cause = `a ${request.kind} left a change out`
    this.check(PageProperty.SYNC_COVERAGE, holds, cause, detail)
    if (isSync) {
      this.check(PageProperty.SYNC_COVERAGE, !wasBack, "a volume that had broken answered a sync")
      return
    }
    if (!receipt) return
    const wanted = { operation: request.operation, effect: PUBLISHED, version }
    const isMine = agrees(wanted, receipt)
    this.check(PageProperty.SYNC_COVERAGE, isMine, "a receipt is about something else")
  }

  /** A page may ask with this version again, so it has to be the one that the change left. */
  private checkVersion(
    request: PageRequest,
    { version }: PageAnswer,
    { version: told, mutationSeq }: PageChange,
  ): void {
    const cause = `a ${request.kind} was answered with another version`
    if (isPublication(request) && told) {
      this.check(PageProperty.ANSWERS, agrees(told, version), cause)
    }
    if (request.kind !== PageRequestKind.CHMOD) return
    const states = Array.from(this.history.statesSince(mutationSeq), stateOf)
    const holds = states.some(({ tree }) => agrees(versionAt(tree, request.path), partsOf(version)))
    this.check(PageProperty.ANSWERS, holds, cause)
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
  private *statesOf({ after, wasBack }: Asked): Iterable<VolumeState> {
    for (const model of this.history.statesSince(after, wasBack)) yield stateOf(model)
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

type PublishRequest = Extract<PageRequest, { readonly isDurable: boolean }>

function isPublication(request: PageRequest): request is PublishRequest {
  return "isDurable" in request
}

/** Every part of a version, without the links that led to the name and without the volume. */
function partsOf(version: EntryVersion | undefined): Readonly<Record<string, string>> {
  const parts = Object.entries(version ?? {}).map(([part, token]: [string, string]) => {
    const links = token.indexOf(LINK_MARK)
    return [part, versionIn(links < 0 ? token : token.slice(0, links))] as const
  })
  return Object.fromEntries(parts)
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
