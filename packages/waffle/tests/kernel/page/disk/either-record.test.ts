/**
 * Each two places of a volume whose root records lead to different trees, each one damaged or one that the device doesn't give now. What a
 * start does is compared with what either record alone leads to, whatever comes back later. So whatever costs a user files, or keeps a
 * volume closed, is one of the kinds below, and nobody has to list the cases.
 *
 * With one record there is nothing to choose, and nobody asks for a name before the system is installed on it. So a choice that asks for
 * more than a start needs shows as a volume that it calls damaged, or keeps closed, although a record leads to a tree.
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { EMPTIED, needsOf } from "../../../../kernel/page/disk-mount.ts"
import { troubleOf } from "../../../../kernel/page/disk-trouble.ts"
import { VolumeError } from "../../../../store/disk/damage.ts"
import { Unreadable } from "../../../../store/disk/disk-file.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { findName } from "../../../../store/disk/emptied.ts"
import { R, readRoots } from "../../../../store/disk/root.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { leavesOf, SIZES } from "../../../store/leaves.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { mounted } from "../../../store/mounted.ts"
import {
  GAP,
  hurt,
  JOINED,
  type Made,
  PAST,
  type Place,
  STATES,
  TOLD,
  Way,
} from "../../../store/two-ways.ts"
import { chooseForFile } from "../../scene.ts"
import { only } from "./apart.ts"
import { chosen, imageOf, programsOf, startOf } from "./used-volume.ts"

await chooseForFile(afterAll)

/** Only for a start that never ends. */
const HANG_MS = 300_000
setDefaultTimeout(HANG_MS)

const IMAGE = imageOf([])

const Kind = {
  RIGHT: "goes by a tree that lacks no more than the other one, whatever comes back",
  // The same, if the blocks came back that only the older one needs, and no others.
  UNDAMAGED: "goes by the newest tree, which has no damage of its own, and may lack more later",
  NEITHER: "closed for now, neither record alone opens",
  EITHER: "closed for now, what comes back decides which tree is the better one",
  HIDDEN: "closed for now, and only a block that can't be read would show that it decides nothing",
  // None of these may be.
  REFUSED: "damaged, although a record leads to a tree",
  NEEDLESS: "closed for now, although it can see that what comes back decides nothing",
  GIVEN_UP: "goes by a tree that may lack more later",
  SILENT: "doesn't tell of a loss, or tells of one that isn't there",
} as const
type Kind = (typeof Kind)[keyof typeof Kind]

interface Look {
  readonly way: Way
  /** So many nodes. */
  readonly lacks: number
  readonly damaged: readonly number[]
  readonly isTold: boolean
}
const CLOSED = { lacks: Infinity, damaged: [], isTold: false }
async function look(file: MemoryFile, open: typeof choose): Promise<Look> {
  const [newest] = readRoots(file) as [Int32Array]
  try {
    const { index, volume, loss } = await open(file)
    const { count, damaged } = index.tree.missing()
    const way = volume.root.words[R.TREE] === newest[R.TREE] ? Way.NEWEST : Way.OLDER
    return { way, lacks: count, damaged, isTold: loss !== undefined }
  } catch (error) {
    if (error instanceof VolumeError) return { ...CLOSED, way: Way.DAMAGED }
    if (error instanceof Unreadable || isRefused(error)) return { ...CLOSED, way: Way.AGAIN }
    throw error
  }
}
/** What the installation says when it can't do without something that the disk doesn't have, or doesn't give. */
function isRefused(error: unknown): boolean {
  const trouble = troubleOf(error)
  return "errno" in trouble && trouble.errno === Errno.EIO
}
/** Whatever is missing after the choice, no start goes back to the other tree. */
async function choose(file: MemoryFile): Promise<SharedDisk> {
  const disk = await chosen(file, IMAGE)
  needsOf(programsOf(IMAGE))(disk.index)
  return disk
}
const install = async (file: MemoryFile): Promise<SharedDisk> => (await startOf(file, IMAGE)).disk
/** What a start does, and what it would do with one of the two records alone. */
interface Looks {
  readonly start: Look
  readonly older: Look
  readonly newest: Look
}
const opens = ({ lacks }: Look): boolean => lacks < Infinity

/** A tree without its top or its map. Nobody can see what else it lacks. */
const HIDING: readonly Place[] = ["older top", "older map", "newest top", "newest map"]

/** `later` is for each way in which what is unread now can come back, or be lost. */
function kindOf(
  { start, older, newest }: Looks,
  later: readonly Looks[],
  unread: readonly Place[],
  made: Made,
): Kind {
  if (start.way === Way.DAMAGED)
    return later.some((one) => opens(one.older) || opens(one.newest)) ? Kind.REFUSED : Kind.RIGHT
  if (start.way === Way.AGAIN) {
    if (!opens(older) && !opens(newest)) return Kind.NEITHER
    const best = new Set(later.map((one) => bestOf(one, made)))
    if (best.size > 1) return Kind.EITHER
    return unread.some((place) => HIDING.includes(place)) ? Kind.HIDDEN : Kind.NEEDLESS
  }
  if (start.isTold !== made.hasGap) return Kind.SILENT
  if (later.every((one) => isGood(start.way, one, made))) return Kind.RIGHT
  const hasOwn = newest.damaged.some((block) => !older.damaged.includes(block))
  return start.way === Way.NEWEST && !hasOwn ? Kind.UNDAMAGED : Kind.GIVEN_UP
}
/** A start can't tell whether the newest tree has more commits after a gap. So of two that lack as much it takes that one then. */
function bestOf({ older, newest }: Looks, { hasGap }: Made): Way {
  const isNewest = newest.lacks < older.lacks || (newest.lacks === older.lacks && hasGap)
  return isNewest ? Way.NEWEST : Way.OLDER
}
/** Only the newest tree may have commits that the other one lacks. */
function isGood(way: Way, { older, newest }: Looks, { hasAll }: Made): boolean {
  if (way === Way.NEWEST) return newest.lacks <= older.lacks
  return older.lacks < newest.lacks || (older.lacks === newest.lacks && hasAll)
}

/** No place, each one, and each two. */
function* some(places: readonly Place[], most = 2): Generator<Place[]> {
  yield []
  if (most === 0) return
  for (const [i, place] of places.entries())
    for (const rest of some(places.slice(i + 1), most - 1)) yield [place].concat(rest)
}
/** All ways to divide them into two parts. */
const splits = <T>(all: readonly T[]): (readonly [T[], T[]])[] =>
  Array.from({ length: 1 << all.length }, (_, bits) => [
    all.filter((_, i) => (bits >> i) % 2 === 0),
    all.filter((_, i) => (bits >> i) % 2 === 1),
  ])

/** Each volume, with the kind of what a start does. */
async function kindsOf(made: Made): Promise<Map<Kind, string[]>> {
  const [older, newest] = [false, true].map((isNewest) => ({
    ...made,
    file: only(made.file, isNewest),
  })) as [Made, Made]
  const group = (one: Made): number => mounted(new MemoryFile(one.file), SIZES).disk.log.group
  expect(group(older) === group(newest)).toBe(made.hasAll)
  const seen = new Map<string, Promise<Looks>>()
  const looks = async (damaged: readonly Place[], unread: readonly Place[]): Promise<Looks> => ({
    start: await look(hurt(made, damaged, unread), choose),
    older: await look(hurt(older, damaged, unread), install),
    newest: await look(hurt(newest, damaged, unread), install),
  })
  /** What isn't given back is lost, as if it were damaged. */
  const without = (lost: readonly Place[]): Promise<Looks> => {
    const name = lost.toSorted().join()
    const one = seen.get(name) ?? looks(lost, [])
    seen.set(name, one)
    return one
  }
  const kinds = new Map<Kind, string[]>()
  const places = (Object.keys(made.at) as Place[]).filter((place) => !place.endsWith(" record"))
  for (const [damaged, unread] of Array.from(some(places)).flatMap(splits)) {
    const later = await Promise.all(splits(unread).map(([lost]) => without(damaged.concat(lost))))
    const now = unread.length > 0 ? await looks(damaged, unread) : later[0]!
    const kind = kindOf(now, later, unread, made)
    kinds.set(kind, (kinds.get(kind) ?? []).concat(`[${damaged}] damaged, [${unread}] unread`))
  }
  return kinds
}

/** The folder that each start gives away is in the node that both trees have. So one bad block hits it, whatever a start goes by. */
function hasOldFolder({ file, at }: Made): boolean {
  const { disk } = mounted(new MemoryFile(file), SIZES)
  const { file: folder } = findName(disk.index, new TextEncoder().encode(EMPTIED.name))!
  return leavesOf(disk).some(({ block, files }) => block === at.shared && files.includes(folder))
}

const REASONS: readonly Kind[] = [
  Kind.RIGHT,
  Kind.UNDAMAGED,
  Kind.NEITHER,
  Kind.EITHER,
  Kind.HIDDEN,
]
test.each([JOINED, GAP, PAST, TOLD])(
  "%s: a start has a reason for all that it gives up",
  async (state) => {
    const made = STATES[state](EMPTIED)
    expect(hasOldFolder(made)).toBe(true)
    const kinds = await kindsOf(made)
    expect(Array.from(kinds).filter(([kind]) => !REASONS.includes(kind))).toEqual([])
    expect(kinds.size).toBe(REASONS.length)
  },
)
