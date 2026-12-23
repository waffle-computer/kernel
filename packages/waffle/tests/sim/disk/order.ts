import { NUMBERS_LEFT_OUT } from "../../../store/disk/segment-log.ts"
import { linesOf, plainFile, type AuditOptions } from "./audit.ts"
import { OrderCheck, OrderWitness } from "./checks.ts"
import { describeSurvivors } from "./device.ts"
import { wrongAgainst, wrongInRescue } from "./harm.ts"
import { Known } from "./known.ts"
import { type Medium, type Pick, ROOT_BYTES, Survival, type Survivors } from "./medium.ts"
import { hasOnlyTornRoot } from "./new-volume.ts"
import { type World } from "../engine.ts"
import type { Volume, VolumeProgram } from "./tab.ts"
import type { FoundEntry } from "./volume-program.ts"

/**
 * A disk that says a flush is done and keeps no order: after a power cut each of the last flushes is there, or not, or in
 * part. The volume then has to open with one of its older states, whole but for contents that are gone, and say so.
 */

const BLOCK = 4096
/** So often the power is cut, each time on what the life before has left. */
const LIVES = 3
/** Commits in each life. The first one after a gap makes a new tree, and the others use blocks again that are free. */
const COMMITS = [1, 3, 9] as const
const PATH = "/later"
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

/** For a case that somebody writes: at each power cut the same happens to every flush, and all the rest goes the plain way. */
export function sameFate(kind: Survival, at: number): { readonly pick: Pick } {
  const answers = [KINDS.indexOf(kind), at, 0]
  let asked = 0
  return { pick: (stream) => (stream === "fate" ? answers[asked++ % answers.length]! : 0) }
}
function fate(pick: Pick): Survivors {
  return {
    kind: KINDS[pick("fate", KINDS.length)]!,
    at: pick("fate", DEPTH),
    lengthsLost: pick("fate", 3),
  }
}

/** Power cuts so far, for `rates.ts`. */
export const tally = { cuts: 0 }

/** What the volume may show: the lines of every state, oldest first, and the last one that an `fsync` covered. */
interface Expected {
  states: string[][]
  confirmed: number
  /** The page has heard that commits are missing, and nobody has said that they know. */
  isTold: boolean
  /** Commits after a gap that can be read. */
  later: number
  /** Every file that was written here, as a line. Commits after a gap can have it. */
  readonly written: string[]
  /**
   * States that a mount could not show any more, by the last one of each row. A tree that was gone can come back: the next
   * one is written to the same blocks, and says the same if nothing has changed.
   */
  readonly former: string[][][]
  /** What each look found, for a message. */
  readonly trail: string[]
}

/** Cut the power, look, go on, and do that again. */
export function liveOn(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  options: AuditOptions,
  pick: Pick,
): void {
  const { past } = options
  const known: Expected = {
    // Before all others, the volume was not there.
    states: [[] as string[]].concat(
      Array.from({ length: past.latest + 1 }, (_, version) =>
        past.pictureAt(version).split("\n").filter(Boolean),
      ),
    ),
    confirmed: past.confirmed + 1,
    isTold: false,
    later: 0,
    written: [],
    former: [],
    trail: [],
  }
  for (let life = 0; life < LIVES; life++) {
    const fates = Array.from({ length: medium.flushesAtRisk }, () => fate(pick))
    medium.cutLoosely(fates, pick)
    tally.cuts++
    const what = `life ${life}: ${fates.map(describeSurvivors).join("; ")}`
    if (!look(world, program, medium, options, known, what)) return
    if (!goOn(world, program, medium, options, known, pick)) return
  }
}

/** The first words of both root records, with their numbers and marks. */
function rootsOf(medium: Medium): string {
  return [0, 1]
    .map((block) => {
      const words = new Uint32Array(ROOT_BYTES / 4)
      medium.read(new Uint8Array(words.buffer), block * BLOCK)
      return `block ${block}: ${Array.from(words, (word) => word.toString(16)).join(" ")}`
    })
    .join("\n")
}

/** False when something is wrong, or nothing more can be said. */
function look(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  options: AuditOptions,
  known: Expected,
  what: string,
): boolean {
  const { past, pages, clock } = options
  const mountOptions = { pages, checkpointAt: Infinity, file: plainFile(medium.copy()), clock }
  let volume: Volume
  let found: FoundEntry[]
  try {
    volume = program.mount(mountOptions)
    found = volume.survey()
  } catch (error) {
    if (hasOnlyTornRoot(program, medium, options, String(error))) {
      world.sometimes(Known.FIRST_FLUSHES_LOST)
      return false
    }
    world.always(
      OrderCheck.OPENS,
      false,
      "a volume does not open after flushes out of order",
      `${String(error)}\nstates ${known.states.length}, saved ${known.confirmed}\n${what}\n${rootsOf(medium)}`,
    )
    return false
  }
  world.always(OrderCheck.OPENS, true, "")
  const unread = found.filter(({ errno }) => errno !== 0)
  const other = unread.find(
    ({ errno, type }) => errno !== program.Errno.IO || type !== program.FileType.FILE,
  )
  world.always(
    OrderCheck.STATE,
    !other,
    "a name cannot be read after flushes out of order",
    `${other?.path} says errno ${other?.errno}\n${what}`,
  )
  if (other) return false
  const shown = new Set(
    linesOf(
      program,
      found.filter(({ errno }) => errno === 0),
    ),
  )
  const missing = unread.map(({ path }) => path)
  const like = (states: readonly string[][]): number =>
    states.findLastIndex((state) => wrongAgainst(state, shown, missing) === undefined)
  const row =
    like(known.states) >= 0 ? known.states : known.former.findLast((states) => like(states) >= 0)
  const isBack = row !== undefined && row !== known.states
  const version = row ? like(row) : -1
  const traces = program.traces(plainFile(medium.copy()))
  const { highest, saved } = traces
  known.trail.push(
    `${what}\nstate ${version} at group ${volume.group}, the file tells of ${highest}, saved ${saved}, ${volume.later} later ones, unread ${missing.join(" ")}`,
  )
  const why =
    version < 0
      ? `${whyNone(known, shown, missing)}\n${pagesOf(found, shown, known)}\n${known.trail.join("\n")}`
      : ""
  world.always(OrderCheck.STATE, version >= 0, "a mount shows what never was", why)
  if (version < 0) return false
  if (missing.length > 0) world.sometimes(OrderWitness.OVERWRITTEN)
  if (
    !isHonest(
      world,
      volume,
      traces,
      isBack || version < known.confirmed,
      known.isTold && !isBack,
      what,
    )
  )
    return false
  // When only contents are missing, the next look may find them in the tree. Then nothing but reading that file tells it.
  const isCut = volume.later > 0 || Math.max(highest, saved) > volume.group
  known.isTold = volume.lostSince !== undefined && (known.isTold || isCut)
  const areKept = volume.later > 0 || known.later === 0 || isBack
  world.always(
    OrderCheck.LATER,
    areKept,
    "commits after a gap are gone, and nobody has said so",
    what,
  )
  if (!areKept) return false
  known.later = volume.later
  if (volume.later > 0) {
    world.sometimes(OrderWitness.RESCUED)
    const later = program.mount({ ...mountOptions, isLater: true }).survey()
    const wrong = wrongInRescue(program, later, { past }, known.written)
    const why =
      wrong === undefined
        ? ""
        : `${wrong}\n${known.states.map((state) => state.join("; ")).join("\n")}\n${what}`
    world.always(
      OrderCheck.LATER,
      wrong === undefined,
      "the commits after a gap show what never was",
      why,
    )
  }
  if (isBack || version < known.states.length - 1) known.former.push(known.states)
  known.states = row!.slice(0, version + 1)
  known.confirmed = version
  return true
}

/** The first word of each page of the files that no state has. */
function pagesOf(
  found: readonly FoundEntry[],
  shown: ReadonlySet<string>,
  { states }: Expected,
): string {
  const paths = Array.from(shown)
    .filter((line) => !states.some((state) => state.includes(line)))
    .map((line) => line.slice(0, line.indexOf(" ")))
  return found
    .filter(({ path }) => paths.includes(path))
    .map(({ path, bytes }) => {
      const words = new Uint32Array(bytes.slice(0, bytes.length & -4).buffer)
      return `${path}: ${Array.from({ length: Math.ceil(words.length / 1024) }, (_, page) => words[page * 1024]!.toString(16)).join(" ")}`
    })
    .join("\n")
}

/** What is wrong with each of the last states, and what they say of the first file that differs. */
function whyNone(
  { states, confirmed }: Expected,
  shown: ReadonlySet<string>,
  missing: readonly string[],
): string {
  const reasons = states.map(
    (state, version) => `${version}: ${wrongAgainst(state, shown, missing)}`,
  )
  const all = Array.from(new Set(states.flat()))
  const strange = Array.from(shown).filter((line) => !all.includes(line))
  return `confirmed ${confirmed}, unread ${missing.join(" ")}\n${reasons.slice(-12).join("\n")}\nin no state: ${strange.join("; ")}\nlast state:\n${states.at(-1)!.join("\n")}\nshown:\n${Array.from(shown).join("\n")}`
}

/**
 * Is something missing, and does the page know? Only what is nowhere in the file cannot be told. `wasTold`: also the look
 * before said so, and what was missing then has not come back.
 */
function isHonest(
  world: World,
  volume: Volume,
  { highest, saved, hasTwoTrees }: ReturnType<VolumeProgram["traces"]>,
  isLost: boolean,
  wasTold: boolean,
  what: string,
): boolean {
  const isTold = volume.lostSince !== undefined
  if (hasTwoTrees) world.sometimes(OrderWitness.TWO_TREES)
  if (isTold) {
    world.sometimes(OrderWitness.GAP)
    world.always(OrderCheck.TELLS, true, "")
    return true
  }
  // The next one may never have been flushed. And when the record of a new beginning is lost, nothing leads to its groups,
  // whose numbers are far above.
  const isOfNewBeginning = highest > volume.group + NUMBERS_LEFT_OUT / 2
  const hasTrace = (highest > volume.group + 1 && !isOfNewBeginning) || saved > volume.group
  world.always(
    OrderCheck.TELLS,
    !wasTold && !(isLost && hasTrace),
    "changes are missing, and nobody is told",
    `opened ${volume.group}, saw ${highest}, saved ${saved}, told before: ${wasTold}\n${what}`,
  )
  if (isLost && !hasTrace) world.sometimes(OrderWitness.SILENT)
  return !wasTold && !(isLost && hasTrace)
}

/** What the commits after a gap show, or nothing when there are none. */
function laterLines(
  program: VolumeProgram,
  medium: Medium,
  { pages, clock }: AuditOptions,
): string {
  const file = plainFile(medium.copy())
  const found = program
    .mount({ pages, checkpointAt: Infinity, file, clock, isLater: true })
    .survey()
  const unread = found.filter(({ errno }) => errno !== 0).map(({ path }) => path)
  return linesOf(
    program,
    found.filter(({ errno }) => errno === 0),
  )
    .concat(unread)
    .join("\n")
}

/** A tab opens the volume and saves a few things. */
function goOn(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  options: AuditOptions,
  known: Expected,
  pick: Pick,
): boolean {
  const { pages, clock } = options
  const later = known.later > 0 ? laterLines(program, medium, options) : undefined
  const checkpointAt = pick("tree", 2) === 0 ? 1 : Infinity
  const volume = program.mount({ pages, checkpointAt, file: plainFile(medium), clock })
  const commits = COMMITS[pick("commits", COMMITS.length)]!
  for (let i = 0; i < commits; i++) {
    const path = `${PATH}-${i % 3}`
    const handle = volume.open(path, 0o644)
    // No two are alike, or a block that is gone could be right again by chance.
    const bytes = new Uint8Array(
      new Uint32Array(BLOCK / 4).fill(STAMP * (known.written.length + 1)).buffer,
    )
    const wrote = handle < 0 ? handle : volume.write(handle, bytes, 0)
    const saved = wrote < 0 ? wrote : volume.saveNow()
    if (handle >= 0) volume.close(handle)
    // The names of the volume can have been in blocks that are gone, or its place is used up. Then every call says so.
    world.always(
      OrderCheck.OPENS,
      saved === 0,
      "a volume that has lost something takes no change",
      `${path}: errno ${-saved}`,
    )
    if (saved !== 0) return false
    volume.rest()
    const { mode, links } = { mode: 0o644, links: 1 }
    const [line] = linesOf(program, [
      {
        path,
        type: program.FileType.FILE,
        mode,
        links,
        bytes,
        target: "",
        errno: 0,
        facts: NO_FACTS,
      },
    ])
    const before = known.states.at(-1)!.filter((other) => !other.startsWith(`${path} `))
    known.states.push(before.concat(line!))
    known.written.push(line!)
    known.confirmed = known.states.length - 1
  }
  if (later === undefined) return true
  const now = laterLines(program, medium, options)
  world.always(
    OrderCheck.LATER,
    now === later,
    "new commits change what the ones after a gap show",
    `before:\n${later}\nnow:\n${now}`,
  )
  return now === later
}
const NO_FACTS = { number: 0, changed: 0n, modified: 0n, contents: 0n }
