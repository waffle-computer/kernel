/** Disks after a power cut around a new tree, what they have, and which blocks a start wants of them. */
import { PAGE } from "../../../kernel/tables/store.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { VolumeError } from "../../../store/disk/damage.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import { SIZES } from "../leaves.ts"
import { MemoryFile, SECTOR } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"
import { type Random, randomFrom } from "../random.ts"
import { isContents, isLog, isRoot, Recorder, type Write } from "../recorder.ts"
import { type Numbers, numbersIn } from "./numbered.ts"
import { Aim, cutAt } from "./power-cut.ts"
import { goOn, type Known, nodesOf, Story, volumeFrom } from "./story.ts"

/** What a start has, and what it tells. */
export interface View {
  readonly mount: Mounted
  readonly group: number
  readonly has: Numbers
  /** Files that give an error. */
  readonly lost: ReadonlySet<string>
  /** The gap that it tells of. */
  readonly loss: string
}
export function lossIn({ disk }: Mounted): string {
  const { loss } = disk.volume
  if (!loss) return ""
  const { segment, at, group } = loss.place
  return [segment, at, group, loss.seen, loss.since].join("/")
}
export function viewOf(mount: Mounted, paths: readonly string[]): View {
  const { group } = mount.disk.log
  const has = numbersIn(mount, paths)
  const lost = new Set(paths.filter((path) => has.get(path) === -Errno.IO))
  return { mount, group, has, lost, loss: lossIn(mount) }
}
/** Nothing when it doesn't open. */
function openedView(file: MemoryFile, paths: readonly string[]): View | undefined {
  try {
    return viewOf(mounted(file, SIZES), paths)
  } catch (error) {
    if (error instanceof VolumeError) return undefined
    throw error
  }
}
/** The disk without the other root record. */
function onlyWith(from: MemoryFile, root: Int32Array): MemoryFile {
  const file = new MemoryFile(from)
  for (const at of [0, PAGE]) {
    const words = new Int32Array(file.bytesAt(at, SECTOR).slice().buffer)
    if (root.some((word, i) => word !== words[i])) file.write(new Uint8Array(SECTOR), { at })
  }
  file.flush()
  return file
}

// ---- Volumes before the cut ----

const VOLUMES = 6
const made = new Map<number, Story>()
function volumeOf(random: Random): Story {
  const seed = 1000 + random.below(VOLUMES)
  const volume = made.get(seed) ?? volumeFrom(seed)
  made.set(seed, volume)
  return volume
}
const copyOf = (story: Story): Story =>
  new Story(new Recorder(new MemoryFile(story.file)), undefined, story)

/** What a start still has of a story. */
function knownOf(story: Story, { mount, group, lost }: View): Known {
  const state = story.states.get(group)!
  const now = new Map(Array.from(state).filter(([path]) => !lost.has(path)))
  const paths = new Map(Array.from(story.paths).filter(([, path]) => now.has(path)))
  return { now, paths, nodes: new Set(nodesOf(mount.disk)), value: story.value }
}
const GONE = -Errno.NOENT
/** Whether each file has what this commit had, or an error. After a gap, a file can also have something of a later one. */
function isAtItsCommit({ states, loose }: Story, { group, has, lost }: View): boolean {
  const known = [states.get(group), loose.get(group)].filter((one) => one !== undefined)
  return Array.from(has).every(
    ([path, number]) => lost.has(path) || known.some((one) => number === (one.get(path) ?? GONE)),
  )
}
const TRIES = 12
/** The volume goes on after a cut that took a commit away and left later ones. Nothing when no cut did. */
function afterLoss(from: Story, random: Random): Story | undefined {
  for (let i = 0; i < TRIES; i++) {
    const story = copyOf(from)
    for (let n = 5 + random.below(6); n > 0; n--) story.save()
    if (random.chance(0.4)) {
      story.tree()
      for (let n = random.below(5); n > 0; n--) story.save()
    }
    const file = new Recorder(cutAt(story, random, story.step - random.below(2)))
    const view = openedView(file, pathsOf(story))
    if (!view || view.loss === "" || !isAtItsCommit(story, view)) continue
    const next = new Story(file, view.mount, knownOf(story, view))
    // Somebody has seen it.
    if (random.chance(0.3)) view.mount.disk.forgetLoss()
    return next
  }
  return undefined
}
function pathsOf({ states, loose }: Story): string[] {
  const all = Array.from(states.values()).concat(Array.from(loose.values()))
  return Array.from(new Set(all.flatMap((one) => Array.from(one.keys()))))
}
export function storyOf(seed: number): Story | undefined {
  const random = randomFrom(seed)
  const from = volumeOf(random)
  const isAfterLoss = random.chance(0.45)
  const story = isAfterLoss ? afterLoss(from, random) : copyOf(from)
  if (story) goOn(story, random, isAfterLoss ? story.leaves : from.leaves)
  return story
}

// ---- Blocks that a start wants ----

const Kind = {
  TOP: "top",
  MAP: "map",
  LOG: "log",
  /** A node that only the older tree has. */
  GIVEN_UP: "given up",
  NODE: "node",
  CONTENTS: "contents",
  RECORD: "record",
} as const
type Kind = (typeof Kind)[keyof typeof Kind]
/** How often each of them is taken. */
const OFTEN: Record<Kind, number> = {
  [Kind.TOP]: 3,
  [Kind.MAP]: 3,
  [Kind.LOG]: 3,
  [Kind.GIVEN_UP]: 4,
  [Kind.NODE]: 2,
  [Kind.CONTENTS]: 1,
  [Kind.RECORD]: 1,
}
export const KINDS: readonly Kind[] = Object.values(Kind).flatMap((kind) =>
  Array.from({ length: OFTEN[kind] }, () => kind),
)
export type Wanted = Record<Kind, readonly number[]>

const blocksOf = ({ at, bytes }: Write): number[] =>
  Array.from({ length: Math.ceil(bytes.length / PAGE) }, (_, i) => Math.floor(at / PAGE) + i)
/** `alone`: what a start has with the newest record only, and with the older one. */
function wantedIn(
  file: MemoryFile,
  recent: readonly Write[],
  alone: readonly (View | undefined)[],
): Wanted {
  const roots = readRoots(file)
  const disks = alone.flatMap((view) => (view ? [view.mount.disk] : []))
  const [newest, older] = alone
  const nodes = disks.map(nodesOf)
  const givenUp =
    newest && older
      ? nodesOf(older.mount.disk).filter((block) => !newest.mount.disk.space.isUsed(block))
      : []
  const contents = recent.filter((write) => isContents(write)).slice(-12)
  const unique = (blocks: readonly number[]): number[] =>
    Array.from(new Set(blocks)).filter((block) => block > 1 && block * PAGE < file.getSize())
  return {
    [Kind.TOP]: unique(roots.map((root) => root[R.TREE]!)),
    [Kind.MAP]: unique(
      roots
        .map((root) => root[R.MAP]!)
        .concat(disks.flatMap(({ volume }) => Array.from(volume.mapBlocks))),
    ),
    [Kind.LOG]: unique(
      roots
        .flatMap((root) => [root[R.LOG_BLOCK]!, root[R.LOG_BLOCK]! + 1])
        .concat(recent.filter(isLog).flatMap(blocksOf)),
    ),
    [Kind.GIVEN_UP]: unique(givenUp),
    [Kind.NODE]: unique(nodes.flat()),
    [Kind.CONTENTS]: unique(contents.flatMap(blocksOf)),
    [Kind.RECORD]: [0, 1],
  }
}

// ---- The cut ----

export interface AfterCut {
  readonly file: MemoryFile
  readonly paths: readonly string[]
  /** What a start has when every block can be read. Nothing when it doesn't open. */
  readonly whole: View | undefined
  /** The same with only one of the records, when that opens. */
  readonly alone: readonly View[]
  readonly wanted: Wanted
}
/** Most cuts are around a tree or its record. */
function aimFor({ trees, over }: Story, random: Random): Aim {
  if (trees.length > 0 && random.chance(0.35)) return Aim.NEW_TREE
  return over.length > 0 && random.chance(0.6) ? Aim.GIVEN_UP : Aim.ANY
}
function endFor({ trees, over, file }: Story, random: Random, aim: Aim): number {
  if (aim === Aim.NEW_TREE) return random.one(trees) + random.below(APART)
  if (aim === Aim.GIVEN_UP) return random.one(over) + random.one([0, 0, 0, 1, 2])
  const records = Array.from(file.steps.keys()).filter((step) => file.steps[step]!.some(isRoot))
  if (records.length > 0 && random.chance(0.8))
    return random.one(records) + 1 + random.below(APART + 1)
  return random.below(file.steps.length)
}
/** Nothing for most cuts that leave two records with the same tree. */
export function afterCut(story: Story, random: Random): AfterCut | undefined {
  const { steps } = story.file
  const aim = aimFor(story, random)
  const end = Math.min(story.step, endFor(story, random, aim))
  const file = cutAt(story, random, end, aim)
  if (random.chance(0.2)) {
    const block = random.one(Array.from(story.nodes))
    file.write(new Uint8Array(PAGE).fill(7), { at: block * PAGE })
    file.flush()
  }
  const roots = readRoots(file)
  const isApart = roots.length === 2 && !leadsToSame(roots[0]!, roots[1]!)
  if (!isApart && random.chance(0.85)) return undefined
  const paths = pathsOf(story)
  const alone = roots.map((root) => openedView(onlyWith(file, root), paths))
  const whole = openedView(new MemoryFile(file), paths)
  const recent = steps.slice(Math.max(0, end - 12), end + 1).flat()
  const wanted = wantedIn(file, recent, alone)
  return { file, paths, whole, alone: alone.filter((view) => view !== undefined), wanted }
}
