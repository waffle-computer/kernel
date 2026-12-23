import { linesOf, plainFile, type AuditOptions } from "./audit.ts"
import { DiskCheck } from "./checks.ts"
import type { Medium } from "./medium.ts"
import { type World } from "../engine.ts"
import type { VolumeProgram } from "./tab.ts"
import type { FoundEntry } from "./volume-program.ts"

const BLOCK = 4096
/** The two root records. The volume has to be whole with either of them. */
const ROOT_BLOCKS = 2

/** What can become of a block long after it was saved. */
export const Harm = {
  /** One bit is another one. */
  FLIPPED: "one bit flipped",
  /** Only zeros come back. */
  EMPTY: "empty",
  /** The disk has put something else there. */
  STRANGER: "with what belongs elsewhere",
} as const
export type Harm = (typeof Harm)[keyof typeof Harm]
/** Most bits of a block say something else than its neighbours, so one is not enough. */
const FLIPS = 8
const HARMS: readonly Harm[] = Array.from({ length: FLIPS }, (): Harm => Harm.FLIPPED).concat(
  Harm.EMPTY,
  Harm.STRANGER,
)

/** What a harmed block led to. */
const Result = {
  REFUSED: "the volume does not open",
  UNREAD: "something cannot be read",
  LEFT_OUT: "the last commit is left out",
  CUT: "commits are left out, and the page is told",
  WHOLE: "all is there",
  WRONG: "wrong",
} as const
interface Seen {
  readonly result: (typeof Result)[keyof typeof Result]
  readonly why?: string
}
const wrong = (why: string): Seen => ({ result: Result.WRONG, why })

export interface HarmOptions extends AuditOptions {
  /** The state without the last commit, which a mount leaves out when it is not whole. */
  readonly least: number
  /** Try no more than this, drawn from all that can be done. */
  readonly most: number
}

function read(medium: Medium, block: number): Uint8Array {
  const bytes = new Uint8Array(BLOCK)
  medium.read(bytes, block * BLOCK)
  return bytes
}

/** Every block that holds something. */
function usedBlocks(medium: Medium): number[] {
  const blocks = Array.from({ length: Math.ceil(medium.size / BLOCK) }, (_, block) => block)
  return blocks.filter((block) => read(medium, block).some((byte) => byte !== 0))
}

/** Contents are all alike to a mount, so of many such blocks only some are harmed. */
const CONTENTS_HARMED = 40
/** Words of what the programs write differ from each other in the same way in every block, see `stamped`. */
function isContents(bytes: Uint8Array): boolean {
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, BLOCK / 4)
  return words.every((word, i) => (word ^ words[0]!) >>> 0 === i)
}
/** All blocks but some of the contents, which are spread over all of them. */
function blocksToHarm(medium: Medium, used: readonly number[]): number[] {
  const contents = used.filter((block) => isContents(read(medium, block)))
  const step = Math.max(1, Math.ceil(contents.length / CONTENTS_HARMED))
  const spared = new Set(contents.filter((_, index) => index % step !== 0))
  return used.filter((block) => !spared.has(block))
}

/**
 * Harm one saved block after the other and read everything. What cannot be read has to say so. Whatever else is shown
 * has to be right, and no name may be missing without an error.
 */
export function harmEach(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  options: HarmOptions,
): void {
  const used = usedBlocks(medium)
  const all = blocksToHarm(medium, used).flatMap((block) => HARMS.map((harm) => ({ block, harm })))
  const count = Math.min(options.most, all.length)
  const results: Record<string, number> = {}
  for (let i = 0; i < count; i++) {
    const { block, harm } = all[count < all.length ? world.pick("harm", all.length) : i]!
    const bytes = harmed(world, harm, read(medium, block), () =>
      read(medium, used[(used.indexOf(block) + 1) % used.length]!),
    )
    const copy = medium.copy()
    copy.write(bytes, block * BLOCK)
    const { result, why } = lookAt(program, copy, block, options)
    results[result] = (results[result] ?? 0) + 1
    world.always(
      DiskCheck.HARM,
      result !== Result.WRONG,
      "harm goes unnoticed, or takes too much with it",
      `block ${block} ${harm}: ${why}`,
    )
  }
  world.note({ harmed: count, ...results })
}

function harmed(
  world: World,
  harm: Harm,
  bytes: Uint8Array,
  stranger: () => Uint8Array,
): Uint8Array {
  if (harm === Harm.EMPTY) return new Uint8Array(BLOCK)
  if (harm === Harm.STRANGER) return stranger()
  // Behind what was written there, nobody looks.
  const length = bytes.findLastIndex((byte) => byte !== 0) + 1
  bytes[world.pick("harmed byte", length)]! ^= 1
  return bytes
}

function lookAt(program: VolumeProgram, medium: Medium, block: number, options: HarmOptions): Seen {
  const { past, pages, clock, least } = options
  const mount = { pages, checkpointAt: Infinity, file: plainFile(medium), clock }
  let found: FoundEntry[]
  let isTold: boolean
  try {
    const volume = program.mount(mount)
    isTold = volume.lostSince !== undefined
    found = volume.survey()
  } catch (error) {
    if (!(error instanceof program.Damaged) || block < ROOT_BLOCKS)
      return wrong(`the mount says ${String(error)}`)
    const why = wrongInRescue(
      program,
      program.mount({ ...mount, isRescue: true }).survey(),
      options,
    )
    return why === undefined ? { result: Result.REFUSED } : wrong(`the rescue ${why}`)
  }
  const unread = found.filter(({ errno }) => errno !== 0)
  const isWhole = block < ROOT_BLOCKS
  const other = unread.find(({ errno }) => isWhole || errno !== program.Errno.IO)
  if (other) return wrong(`${other.path} says errno ${other.errno}`)
  const shown = new Set(
    linesOf(
      program,
      found.filter(({ errno }) => errno === 0),
    ),
  )
  const missing = unread.map(({ path }) => path)
  const reasons: string[] = []
  const oldest = isTold ? 0 : least
  for (let version = past.latest; version >= (isWhole ? past.latest : oldest); version--) {
    const reason = wrongAgainst(past.pictureAt(version).split("\n").filter(Boolean), shown, missing)
    if (reason === undefined && version < least) return { result: Result.CUT }
    if (reason === undefined) return { result: resultOf(unread.length, version === past.latest) }
    reasons.push(reason)
  }
  return wrong(reasons[0]!)
}

function resultOf(unread: number, isLatest: boolean): Seen["result"] {
  if (unread > 0) return Result.UNREAD
  return isLatest ? Result.WHOLE : Result.LEFT_OUT
}

/** Where a rescue puts what has lost its name. */
const LOST_AND_FOUND = "/lost+found"
/**
 * A rescue gives what is left. Commits can be missing from some place on, so each file may be from any time, but as a
 * whole. Of a file without a name the contents have to be some that a file once had. `others` are lines of what was
 * written after a gap, without this history. More commits can be missing among those. Should one of them have renamed a
 * file, the file still has its older name.
 */
export function wrongInRescue(
  program: VolumeProgram,
  found: readonly FoundEntry[],
  { past }: Pick<AuditOptions, "past">,
  others?: readonly string[],
): string | undefined {
  const old = Array.from({ length: past.latest + 1 }, (_, version) =>
    past.pictureAt(version).split("\n"),
  )
    .flat()
    .map(withoutCount)
  const known = old.concat((others ?? []).map(withoutCount))
  const lines = new Set(known)
  const contents = new Set(known.map(contentsOf))
  const [oldPaths, oldContents] = [new Set(old.map(pathOf)), new Set(old.map(contentsOf))]
  const canHaveOldName = (line: string): boolean =>
    others !== undefined && oldPaths.has(pathOf(line)) && oldContents.has(contentsOf(line))
  const read = linesOf(
    program,
    found.filter(({ errno }) => errno === 0),
  ).map(withoutCount)
  const extra = read.find((line) => {
    if (line.startsWith(`${LOST_AND_FOUND} `)) return false
    if (line.startsWith(LOST_AND_FOUND)) return !contents.has(contentsOf(line))
    return !lines.has(line) && !canHaveOldName(line)
  })
  return extra === undefined ? undefined : `shows ${extra}`
}
/** A file can lose one of its names and keep another. */
const withoutCount = (line: string): string => line.replace(/ with \d+ names,/, "")
/** A line of a picture without the path. */
const contentsOf = (line: string): string => line.slice(line.indexOf(" "))
const pathOf = (line: string): string => line.slice(0, line.indexOf(" "))

/** Nothing may be shown that is not in `expected`, and nothing be missing but at or below what could not be read. */
export function wrongAgainst(
  expected: readonly string[],
  shown: ReadonlySet<string>,
  unread: readonly string[],
): string | undefined {
  const extra = Array.from(shown).find((line) => !expected.includes(line))
  if (extra !== undefined) return `shows ${extra}`
  const isExcused = (path: string): boolean =>
    unread.some((lost) => lost === "/" || lost === path || path.startsWith(`${lost}/`))
  const gone = expected.find(
    (line) => !shown.has(line) && !isExcused(line.slice(0, line.indexOf(" "))),
  )
  return gone === undefined ? undefined : `is silent about ${gone}`
}
