import { NUMBERS_LEFT_OUT } from "../../../store/disk/segment-log.ts"
import { linesOf, type AuditOptions } from "./audit.ts"
import { OrderCheck, OrderWitness } from "./checks.ts"
import { describeSurvivors } from "./device.ts"
import { forgottenOf } from "./forgotten-numbers.ts"
import { wrongAgainst } from "./harm.ts"
import { Known } from "./known.ts"
import { knownReasons, lackingIn, Lacks } from "./last-commit.ts"
import { type Medium, type Pick, Survival, type Survivors } from "./medium.ts"
import { hasOnlyTornRoot } from "./new-volume.ts"
import { pagesOf, rootsOf, type Shown, whyNone } from "./order-report.ts"
import { plainFile } from "./plain-file.ts"
import { type Commit, leftOutOfRescue, wrongInRescue } from "./rescued.ts"
import { isTimeBefore, isTimeOf, type Match, type State, States } from "./states.ts"
import { type World } from "../engine.ts"
import type { Volume, VolumeProgram } from "./tab.ts"
import type { Facts, FoundEntry, MountOptions } from "./volume-program.ts"
import { BLOCK } from "./whole-roots.ts"

/**
 * A disk that says a flush is done and keeps no order: after a power cut each of the last flushes is there, or not, or in
 * part. The volume then has to open with one of its older states, whole but for contents that are gone, and say so.
 */

/** So often the power is cut, each time on what the life before has left. */
const LIVES = 3
/** Commits in each life. The first one after a gap makes a new tree, and the others use blocks again that are free. */
const COMMITS = [1, 3, 9] as const
const PATH = "/later"
/** Each can keep a piece of a record that has not arrived. */
const ROOT_PLACES = 2
const FILE_MODE = 0o644
/** Any odd number does, as long as no byte of the products is often zero. */
const STAMP = 0x9e37_79b1
/** Mostly a whole flush is there or not. */
const KINDS: readonly Survival[] = [
  Survival.ALL,
  Survival.ALL,
  Survival.NONE,
  ...Object.values(Survival),
]
const DEPTH = 6

/** For a case that somebody writes: what happens to each flush, one after the other and then from the start again. All the rest goes the plain way. */
export function fates(...flushes: readonly (readonly [Survival, number, lengthsLost?: number])[]): {
  readonly pick: Pick
} {
  const answers = flushes.flatMap(([kind, at, lost = 0]) => [KINDS.indexOf(kind), at, lost])
  let asked = 0
  return { pick: (stream) => (stream === "fate" ? answers[asked++ % answers.length]! : 0) }
}
/** The same happens to every flush at each power cut. */
export const sameFate = (kind: Survival, at: number): { readonly pick: Pick } => fates([kind, at])
function fate(pick: Pick): Survivors {
  return {
    kind: KINDS[pick("fate", KINDS.length)]!,
    at: pick("fate", DEPTH),
    lengthsLost: pick("fate", 3),
  }
}

/** Power cuts so far, for `rates.ts`. */
export const tally = { cuts: 0 }

/** What a mount of a copy says after a power cut. */
interface Look {
  readonly volume: Volume
  readonly found: readonly FoundEntry[]
  readonly shown: Shown
  readonly traces: ReturnType<VolumeProgram["traces"]>
  readonly isLike: (state: State) => boolean
}
const NO_FACTS: Facts = { number: 0, changed: 0n, modified: 0n, contents: 0n, accessed: 0n }

/** Cut the power, look, go on, and do that again. */
export function liveOn(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  options: AuditOptions,
  pick: Pick,
): void {
  const volume = new LooseVolume(world, program, medium, options, pick)
  for (let life = 0; life < LIVES; life++) if (!volume.live(life)) return
}

class LooseVolume {
  private readonly states: States
  /** Since when changes are missing, as the page has heard it last. Nobody has said that they know. */
  private heardSince: number | undefined
  /** It has to hear that again. */
  private hasToHear = false
  /** There are commits after a gap that can be read. */
  private hasLater = false
  /** What was written here. Commits after a gap can have it. */
  private readonly written: Commit[] = []
  /** The numbers of commits that only took names out of the old folder. */
  private readonly withoutFile = new Set<number>()
  /** What programs before that have called the files of commits that are missing now. */
  private readonly taken = new Set<number>()
  /** The numbers in the commits after a gap that can be read now. */
  private laterFiles: ReadonlySet<number> = new Set()
  /** Those of `taken` that nothing on the disk told of after a power cut, which is `Known.NUMBERS_FORGOTTEN`. */
  private readonly forgotten = new Set<number>()
  /** Contents that could not be read once. */
  private readonly unreadable = new Set<unknown>()
  /** What each look found, for a message. */
  private readonly trail: string[] = []
  /** The last power cut. */
  private cut = ""

  constructor(
    private readonly world: World,
    private readonly program: VolumeProgram,
    private readonly medium: Medium,
    private readonly options: AuditOptions,
    private readonly pick: Pick,
  ) {
    this.states = new States(options.past, medium.certainFlushes)
    // Of the contents that were on the disk for certain, only what the page has heard of before may be missing.
    for (const { state } of options.past.upTo(options.past.latest))
      for (const [path, told] of state.toldOf(medium)) {
        this.unreadable.add(state.contents().get(path))
        this.heardSince = told
      }
  }

  /** False when something is wrong, or nothing more can be said. */
  live(life: number): boolean {
    const { medium, pick, states } = this
    const least = states.leastBy(medium.certainFlushes)
    const fates = Array.from({ length: medium.flushesAtRisk }, () => fate(pick))
    medium.cutLoosely(fates, pick)
    tally.cuts++
    this.cut = `life ${life}: ${fates.map(describeSurvivors).join("; ")}`
    const look = this.look(states.all[least]!)
    const match = look && this.matchOf(look, least)
    if (!match || !this.isHonest(look, match) || !this.keepsLater(look, match)) return false
    states.goOnFrom(match)
    return this.goOn()
  }

  /** Whether it is right. `why` says more when it is not. */
  private expect(
    check: OrderCheck,
    isRight: boolean,
    cause: string,
    why = (): string => this.cut,
  ): boolean {
    this.world.always(check, isRight, cause, isRight ? "" : why())
    return isRight
  }
  /** For a mount of a copy, which changes nothing. */
  private get copy(): MountOptions {
    const { pages, clock } = this.options
    return { pages, checkpointAt: Infinity, file: plainFile(this.medium.copy()), clock }
  }
  /** One line for each name that can be read. */
  private linesOf(found: readonly FoundEntry[]): readonly string[] {
    return linesOf(
      this.program,
      found.filter(({ errno }) => errno === 0),
    )
  }

  // ---- What a mount shows ----

  /** `certain`: the last saved state that no power cut can take. */
  private look(certain: State): Look | undefined {
    const { world, program, medium, options, states } = this
    const hadFiles = certain.lines.length > 0
    let volume: Volume
    let found: readonly FoundEntry[]
    try {
      volume = program.mount(this.copy)
      found = volume.survey()
    } catch (error) {
      if (!hadFiles && hasOnlyTornRoot(program, medium, options, String(error), ROOT_PLACES)) {
        world.sometimes(Known.FIRST_FLUSHES_LOST)
        return undefined
      }
      const why = (): string =>
        `states ${states.all.length}, saved ${states.confirmed}\n${this.cut}\n${rootsOf(medium)}\n${String(error)}`
      this.expect(OrderCheck.OPENS, false, "a volume does not open after flushes out of order", why)
      return undefined
    }
    this.expect(OrderCheck.OPENS, true, "")
    const unread = found.filter(({ errno }) => errno !== 0).map(({ path }) => path)
    const shown = { lines: new Set(this.linesOf(found)), unread }
    const traces = program.traces(plainFile(medium.copy()))
    const isLike = ({ lines }: State): boolean =>
      wrongAgainst(lines, shown.lines, unread) === undefined &&
      // A file that cannot be read has its name all the same.
      unread.every((path) => lines.some((line) => line.startsWith(`${path} `)))
    return { volume, found, shown, traces, isLike }
  }

  /**
   * It has to be a state that the volume once had, and not one from before what the disk had for certain. Files of it can be
   * unreadable, but only when somebody has written to them since.
   */
  private matchOf(look: Look, least: number): Match | undefined {
    const { world, program, states } = this
    const { volume, found, shown, traces, isLike } = look
    const { STATE } = OrderCheck
    const other = found.find(
      ({ errno, type }) =>
        errno !== 0 && (errno !== program.Errno.IO || type !== program.FileType.FILE),
    )
    const whyUnnamed = (): string => `${other?.path} says errno ${other?.errno}\n${this.cut}`
    if (!this.expect(STATE, !other, "a name cannot be read after flushes out of order", whyUnnamed))
      return undefined
    const match = states.find(isLike, least)
    this.trail.push(
      `${this.cut}\nstate ${match?.index ?? "unknown"} at group ${volume.group}, and state ${least} was on the disk for certain. The file tells of ${traces.highest}, saved ${traces.saved}, ${volume.later.length} later ones, unread ${shown.unread.join(" ")}`,
    )
    const trail = this.trail.join("\n")
    const whyUnknown = (): string =>
      `${whyNone(states.all, shown)}\n${pagesOf(found, shown, states.all)}\n${trail}`
    if (!this.expect(STATE, match !== undefined, "a mount shows what never was", whyUnknown))
      return undefined
    const isWhole = states.isWhole(match!, least)
    if (
      !this.expect(STATE, isWhole, "a change is gone that was on the disk for certain", () => trail)
    )
      return undefined
    const certain = new Set(states.all[least]!.contents().values())
    for (const known of this.unreadable) certain.delete(known)
    const contents = match!.row[match!.index]!.contents()
    const gone = shown.unread.find((path) => certain.has(contents.get(path)))
    const cause = "contents are gone that were on the disk for certain"
    if (!this.expect(STATE, gone === undefined, cause, () => `${gone}\n${trail}`)) return undefined
    if (shown.unread.length > 0) world.sometimes(OrderWitness.OVERWRITTEN)
    for (const path of shown.unread) this.unreadable.add(contents.get(path))
    return match
  }

  // ---- What the page hears ----

  /** Is something missing, and does the page know since when? */
  private isHonest(look: Look, match: Match): boolean {
    const { volume, traces } = look
    if (traces.hasTwoTrees) this.world.sometimes(OrderWitness.TWO_TREES)
    const { group, later } = volume
    const { highest, saved } = traces
    // The next one may never have been flushed.
    const hasTrace = highest > group + 1 || saved > group
    if (volume.lostSince === undefined)
      return this.maySayNothing(look, match, hasTrace || traces.isNameless)
    this.world.sometimes(OrderWitness.GAP)
    return this.tellsRight(look, match, volume.lostSince, hasTrace || later.length > 0)
  }
  private whyTold({ volume, traces }: Look): string {
    return `since ${volume.lostSince}, told before ${this.heardSince}, opened ${volume.group}, saw ${traces.highest}, saved ${traces.saved}\n${this.cut}`
  }

  private lacks({ volume, found }: Look): ReadonlySet<Lacks> | undefined {
    return lackingIn(this.program, this.medium, volume.group, found)
  }

  /** Only what is nowhere in the file cannot be told. Once the page has heard of a gap, it has to, unless that has come back. */
  private maySayNothing(look: Look, match: Match, hasTrace: boolean): boolean {
    const { world, states, hasToHear } = this
    const { volume, traces, shown } = look
    // When the record of a new beginning is lost, nothing leads to its groups, whose numbers are far above.
    const isOfNewBeginning =
      traces.highest > volume.group + NUMBERS_LEFT_OUT / 2 && traces.saved <= volume.group
    const isKnown = hasTrace && !isOfNewBeginning
    const isLost = match.isBack || match.index < states.confirmed
    if (isLost && !isKnown) world.sometimes(OrderWitness.SILENT)
    // Every mount reads what the last commit has written, unless a tree has it. A root record says that it was saved.
    const isHurt =
      shown.unread.length > 0 &&
      traces.saved >= volume.group &&
      this.lacks(look)?.has(Lacks.CONTENTS)
    const isRight = (!hasToHear || match.isBack) && !(isLost && isKnown) && !isHurt
    const cause = "changes are missing, and nobody is told"
    const isExpected = this.expect(OrderCheck.TELLS, isRight, cause, () => this.whyTold(look))
    this.heardSince = undefined
    this.hasToHear = false
    return isExpected
  }

  /** The page hears of a loss only when there is one, and since when. After that it has to hear the same again. */
  private tellsRight(look: Look, match: Match, since: number, hasTrace: boolean): boolean {
    const { world, states, heardSince } = this
    const { volume, traces, shown, isLike } = look
    const { TELLS } = OrderCheck
    const why = (): string => this.whyTold(look)
    const isMissing =
      heardSince !== undefined ||
      // Without a root record nobody can say whether the first commits of a new volume were saved.
      traces.isNameless ||
      hasTrace ||
      shown.unread.length > 0 ||
      match.isBack ||
      match.index < states.confirmed
    // Only a flush that had returned makes a mount say so. A commit behind this one proves that too.
    const wasFlushed = traces.saved >= volume.group || traces.highest > volume.group
    const lacks = this.lacks(look)
    const known = !isMissing && wasFlushed ? knownReasons(lacks) : []
    for (const reason of known) world.sometimes(reason)
    const isHurt = lacks && lacks.size > 0
    // A later gap alone can explain the warning if all missing pages belong to unnamed files
    // or to files whose contents are still being brought.
    const mayNameGap = hasTrace && knownReasons(lacks).length > 0
    const isTime =
      since === heardSince ||
      (isHurt !== false && isTimeBefore(since, match.row.slice(0, match.index + 1), 0)) ||
      ((!isHurt || mayNameGap) && isTimeOf(since, match.row, isLike))
    const isRight =
      this.expect(
        TELLS,
        isMissing || known.length > 0,
        "the page is told of a loss, and nothing is missing",
        why,
      ) && this.expect(TELLS, isTime, "changes are missing since another time than it is told", why)
    // When only contents are missing, the next look may find them in the tree. Then nothing but reading that file tells it.
    this.hasToHear ||= hasTrace || traces.highest > volume.group
    this.heardSince = since
    return isRight
  }
  /** The commits after a gap stay until somebody says that they know. */
  private keepsLater({ volume }: Look, { row, index, isBack }: Match): boolean {
    const { later } = volume
    const { world, program, medium, options, written, taken, forgotten } = this
    const { LATER } = OrderCheck
    const areKept = later.length > 0 || !this.hasLater || isBack
    this.hasLater = later.length > 0
    this.laterFiles = volume.laterFiles
    if (!this.expect(LATER, areKept, "commits after a gap are gone, and nobody has said so"))
      return false
    // A later cut can leave a record that accounts for a previously forgotten number.
    if (forgotten.size > 0) {
      const next = program.nextNumber(plainFile(medium))
      for (const number of forgotten) if (number < next) forgotten.delete(number)
    }
    if (later.length === 0) return true
    world.sometimes(OrderWitness.RESCUED)
    const missing = row.slice(index + 1).flatMap((state) => state.numbers())
    for (const number of missing) taken.add(number)
    for (const number of forgottenOf(program, medium, options, missing)) forgotten.add(number)
    const rescued = program.mount({ ...this.copy, isLater: true }).survey()
    const old = linesOf(program, program.oldEntries())
    const lines = written.map(({ line }) => line).concat(old)
    const wrong =
      wrongInRescue(program, rescued, this.options, lines) ??
      leftOutOfRescue(program, rescued, later, written, this.withoutFile)
    const commits = written.map(({ group, path, number }) => `${group}: ${path} is ${number}`)
    const why = (): string =>
      `${wrong}\nshows ${rescued.map(({ path, errno, facts }) => `${path} is ${facts.number}, errno ${errno}`).join("; ")}\ncommits ${later.join(" ")} of ${commits.join("; ")}\n${this.trail.join("\n")}`
    const cause = "the commits after a gap do not show what they have"
    return this.expect(LATER, wrong === undefined, cause, why)
  }

  // ---- What a tab does then ----

  /** A tab opens the volume and saves a few things. */
  private goOn(): boolean {
    const { program, medium, options, pick } = this
    const { pages, clock } = options
    const later = this.laterLines()
    const checkpointAt = pick("tree", 2) === 0 ? 1 : Infinity
    const volume = program.mount({ pages, checkpointAt, file: plainFile(medium), clock })
    const commits = COMMITS[pick("commits", COMMITS.length)]!
    for (let i = 0; i < commits; i++) if (!this.save(volume, `${PATH}-${i % 3}`)) return false
    const now = this.laterLines()
    return this.expect(
      OrderCheck.LATER,
      now === later,
      "new commits change what the ones after a gap show",
      () => `before:\n${later}\nnow:\n${now}`,
    )
  }
  /** What the commits after a gap show, or nothing when there are none. */
  private laterLines(): string {
    if (!this.hasLater) return ""
    const found = this.program.mount({ ...this.copy, isLater: true }).survey()
    const unread = found.filter(({ errno }) => errno !== 0).map(({ path }) => path)
    return this.linesOf(found).concat(unread).join("\n")
  }

  private save(volume: Volume, path: string): boolean {
    const { program, medium, states, written } = this
    const handle = volume.open(path, FILE_MODE)
    // No two are alike, or a block that is gone could be right again by chance.
    const bytes = new Uint8Array(
      new Uint32Array(BLOCK / 4).fill(STAMP * (written.length + 1)).buffer,
    )
    const wrote = handle < 0 ? handle : volume.write(handle, bytes, 0)
    const saved = wrote < 0 ? wrote : volume.saveNow()
    if (handle >= 0) volume.close(handle)
    // The names of the volume can have been in blocks that are gone, or its place is used up. Then every call says so.
    const cause = "a volume that has lost something takes no change"
    if (!this.expect(OrderCheck.OPENS, saved === 0, cause, () => `${path}: errno ${-saved}`))
      return false
    const { group } = volume
    const { flushes } = medium
    const facts = volume.factsOf(path) ?? NO_FACTS
    const { number } = facts
    const before = states.latest
    const isNew = !before.lines.some((line) => line.startsWith(`${path} `))
    const why = (): string => `${path} has number ${number}\n${this.trail.join("\n")}`
    const isFree = !isNew || this.isFree(number)
    if (!this.expect(OrderCheck.GIVES, isFree, "a new file is called like a missing one", why))
      return false
    volume.rest()
    for (let number = group + 1; number <= volume.group; number++) this.withoutFile.add(number)
    const file = { path, type: program.FileType.FILE, mode: FILE_MODE, links: 1, errno: 0 }
    const [line] = linesOf(program, [{ ...file, bytes, target: "", facts }])
    written.push({ group, path, line: line!, number })
    const state = {
      lines: before.lines.filter((other) => !other.startsWith(`${path} `)).concat(line!),
      changedAt: facts.changed,
      contents: () => new Map(before.contents()).set(path, line),
      numbers: before.numbers,
    }
    states.add(state, flushes)
    return true
  }

  /** Whether a new file may have this number. */
  private isFree(number: number): boolean {
    const { world, laterFiles, taken, forgotten } = this
    if (laterFiles.has(number)) return false
    if (!taken.has(number)) return true
    if (!forgotten.has(number)) return false
    world.sometimes(Known.NUMBERS_FORGOTTEN)
    return true
  }
}
