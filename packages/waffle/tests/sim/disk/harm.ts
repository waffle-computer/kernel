import { linesOf, type AuditOptions } from "./audit.ts"
import { DiskCheck } from "./checks.ts"
import type { Medium } from "./medium.ts"
import { plainFile } from "./plain-file.ts"
import { wrongInRescue } from "./rescued.ts"
import { type World } from "../engine.ts"
import type { VolumeProgram } from "./tab.ts"
import type { FoundEntry, MountOptions, Piece } from "./volume-program.ts"
import { BLOCK } from "./whole-roots.ts"

/** The two root records. The volume has to be whole with either of them. */
const ROOT_BLOCKS = 2

/** What can become of a block long after it was saved. */
const Harm = {
  /** One bit is another one. */
  FLIPPED: "one bit flipped",
  /** Only zeros come back. */
  EMPTY: "empty",
  /** The disk has put something else there. */
  STRANGER: "with what belongs elsewhere",
} as const
type Harm = (typeof Harm)[keyof typeof Harm]
/** Most bits of a block say something else than its neighbours, so one is not enough. */
const FLIPS = 8
/** The stream that says which byte has it. */
export const HARMED_BYTE = "harmed byte"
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
  const pieces = program.logPieces(plainFile(medium))
  const results: Record<string, number> = {}
  for (let i = 0; i < count; i++) {
    const { block, harm } = all[count < all.length ? world.pick("harm", all.length) : i]!
    const bytes = harmed(world, harm, read(medium, block), () =>
      read(medium, used[(used.indexOf(block) + 1) % used.length]!),
    )
    const copy = medium.copy()
    copy.write(bytes, block * BLOCK)
    const piece = pieces.find(({ first, last }) => first <= block && block <= last)
    const { result, why } = lookAt(program, copy, { block, piece }, options)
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
  bytes[world.pick(HARMED_BYTE, length)]! ^= 1
  return bytes
}

interface Harmed {
  readonly block: number
  /** What of the log is in it. */
  readonly piece: Piece | undefined
}
function lookAt(
  program: VolumeProgram,
  medium: Medium,
  { block, piece }: Harmed,
  options: HarmOptions,
): Seen {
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
    return rescued(program, mount, options)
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
  // Only from the harmed commit on may anything be left out.
  const oldest = isTold && piece ? Math.min(least, past.savedBefore(piece.group)) : least
  for (let version = past.latest; version >= (isWhole ? past.latest : oldest); version--) {
    const reason = wrongAgainst(past.pictureAt(version).split("\n").filter(Boolean), shown, missing)
    if (reason === undefined && version < least) return { result: Result.CUT }
    if (reason === undefined) return { result: resultOf(unread.length, version === past.latest) }
    reasons.push(reason)
  }
  return wrong(reasons[0]!)
}

/** What a volume that does not open still gives. Only where it says that parts of it are missing, names may be. */
function rescued(program: VolumeProgram, mount: MountOptions, options: HarmOptions): Seen {
  const volume = program.mount({ ...mount, isRescue: true })
  const found = volume.survey()
  const { past, least } = options
  const unread = found.filter(({ errno }) => errno !== 0).map(({ path }) => path)
  const lines = linesOf(
    program,
    found.filter(({ errno }) => errno === 0),
  )
  const isSilent = (version: number): string | undefined =>
    wrongAgainst(past.pictureAt(version).split("\n").filter(Boolean), new Set(lines), unread)
  const silent = isSilent(past.latest) && isSilent(least)
  const why = wrongInRescue(program, found, options) ?? (volume.saysAllIsThere ? silent : undefined)
  return why === undefined ? { result: Result.REFUSED } : wrong(`the rescue ${why}`)
}

function resultOf(unread: number, isLatest: boolean): Seen["result"] {
  if (unread > 0) return Result.UNREAD
  return isLatest ? Result.WHOLE : Result.LEFT_OUT
}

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
