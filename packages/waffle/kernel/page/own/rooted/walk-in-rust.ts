/** Where a path leads that must not leave a folder, as `walk.ts`. One look of the core in Rust tells all of it, see `core/src/facts.rs`. */
import {
  type AskedPath,
  type FactsText,
  type FileDetails,
  type FilesInRust,
  FileType,
  newStat,
  PathHow,
  StoreErrno,
  type StoreStat,
} from "../../../core.ts"
import { ROOT } from "../files/rights.ts"
import { End, Links, type Start, stepsOf, UP } from "./walk.ts"
import type { Walker } from "./walker.ts"

const HERE = "."
const HOW_LINKS: Readonly<Record<Links, number>> = {
  [Links.FOLLOWED]: 0,
  [Links.RELATIVE]: PathHow.LINKS_RELATIVE,
  [Links.NONE]: PathHow.LINKS_NONE,
}
const HOW_END: Readonly<Record<End, number>> = {
  [End.FILE]: PathHow.FOLLOWED,
  [End.ITSELF]: 0,
  [End.NAME]: PathHow.TAKES_NAME,
}
/** The rule for Rust, in bits of `PathHow`. */
const howOf = ({ links, user, volume, keepsName }: Start, end: End): number =>
  PathHow.IS_ROOTED |
  HOW_LINKS[links] |
  HOW_END[end] |
  (user === ROOT ? 0 : PathHow.AS_USER) |
  (volume === undefined ? 0 : PathHow.ONE_VOLUME) |
  (keepsName ? PathHow.KEEPS_NAME : 0)

/** What was asked, and what the look has told of it. */
interface Seen {
  readonly row: number
  readonly path: string
  readonly how: number
  readonly facts: FileDetails
}

export class WalkInRust implements Walker {
  private seen: Seen | undefined
  /** For a path that names nothing. */
  private readonly nothing = newStat()

  /** `wants` is what each look tells beside the rest. */
  constructor(
    private readonly files: FilesInRust,
    private readonly wants?: FactsText,
  ) {}

  to(from: Start, path: string, end: End): number {
    const { row, moved } = from
    const { wants } = this
    const how = howOf(from, end)
    this.seen = undefined
    const facts = this.files.look(path, { from: row, how, moved, wants })
    if (typeof facts !== "object") return this.files.sure(facts)
    this.seen = { row, path, how, facts }
    return facts.isShort ? -StoreErrno.NOENT : facts.user
  }
  get found(): StoreStat {
    return this.seen?.facts.stat ?? this.nothing
  }
  get isThere(): boolean {
    return this.seen?.facts.stat !== undefined
  }
  get directory(): number {
    return this.seen?.facts.directory ?? 0
  }
  get directoryIno(): number {
    return this.seen?.facts.directoryIno ?? 0
  }
  get name(): string {
    return this.seen?.facts.name ?? ""
  }
  get isOwnName(): boolean {
    return this.seen?.facts.nameAt !== undefined
  }
  get hasSlash(): boolean {
    return this.seen?.facts.hasSlash ?? false
  }
  get user(): number {
    return this.seen?.facts.user ?? ROOT
  }
  get goesUp(): boolean {
    const { seen } = this
    return seen !== undefined && stepsOf(seen.path.slice(endOfName(seen))).includes(UP)
  }
  get step(): string {
    return this.name || HERE
  }
  owner(): number {
    return this.seen?.facts.owner ?? ROOT
  }
  mayChangeNames(): number {
    return this.seen?.facts.mayChangeName ?? 0
  }
  target(): string | number {
    const { seen } = this
    return seen?.facts.stat?.type === FileType.LINK ? seen.facts.text : -StoreErrno.INVAL
  }
  /** The look has told it, so it is of the same moment as all the rest. */
  place(): string | number {
    const { seen } = this
    return seen?.facts.stat?.type === FileType.DIR ? seen.facts.text : -StoreErrno.NOTDIR
  }
  hasVolumes(): boolean {
    return this.seen?.facts.hasVolumes ?? false
  }

  again(
    call: (path: string, asked: AskedPath) => number | undefined,
    isUnchanged = false,
  ): number | undefined {
    const { seen } = this
    // Behind a link that leads nowhere there is no name that a change could be about.
    if (!seen || (seen.facts.isShort && !this.isOwnName)) return -StoreErrno.NOENT
    const { row, path, facts } = seen
    const { directoryIno: directory, moved, name, stat } = facts
    const whole = isUnchanged ? stat : undefined
    const how = seen.how | (stat ? 0 : PathHow.IS_NEW)
    return call(path.slice(0, endOfName(seen)) || HERE, {
      from: row,
      expected: stat,
      unchanged: whole,
      changed: whole,
      rooted: { how, moved, end: { directory, name } },
    })
  }
}

/** Where the name ends that the look has come to. That is the end of the path, unless an earlier name is missing. */
const endOfName = ({ path, facts }: Seen): number =>
  facts.isShort ? (facts.nameAt ?? 0) + facts.name.length : path.length
