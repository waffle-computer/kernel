import { afterAll, expect, test } from "bun:test"
import { StoreErrno as Errno } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { Outdated } from "../../../store/disk/damage.ts"
import { Unreadable } from "../../../store/disk/disk-file.ts"
import {
  type AfterCut,
  afterCut,
  KINDS,
  lossIn,
  storyOf,
  type View,
  viewOf,
} from "../cuts/after-cut.ts"
import { numberIn, numbersIn, putNumber } from "../cuts/numbered.ts"
import { cutAt } from "../cuts/power-cut.ts"
import { NEVER, SIZES } from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"
import { type Random, randomFrom } from "../random.ts"
import { UnreadFile } from "../unread-file.ts"

/**
 * A power cut around a new tree, and then one or two blocks that the device doesn't give: for one or two looks of a start, for some reads,
 * or for all of a start. The start that opens saves something, and later all can be read again. Whatever the disk had is still there then,
 * or a page has heard of a loss. A doubt doesn't count: that one only says that something may be missing.
 */

await chooseForFile(afterAll)

const LOOKS = 3
const ALWAYS = Infinity

/** A start as a page makes it, without the pauses. Returns the error when it stays closed. */
function start(file: UnreadFile): Mounted | Error {
  for (file.look = 1; ; file.look++) {
    const isLast = file.look === LOOKS
    try {
      const mount = mounted(file, SIZES)
      if (isLast || !mount.disk.volume.doubt) return mount
    } catch (error) {
      if (isLast || !(error instanceof Unreadable)) return error as Error
    }
  }
}

function chooseUnread(file: UnreadFile, random: Random, wanted: AfterCut["wanted"]): void {
  file.isByReads = random.chance(0.15)
  const many = random.chance(0.5) ? 1 : 2
  for (let i = 0; i < 20 && file.unread.size < many; i++) {
    const blocks = wanted[random.one(KINDS)]
    const block = blocks.length > 0 ? random.one(blocks) : undefined
    if (block === undefined || file.unread.has(block)) continue
    const looks = file.isByReads ? 1 + random.below(3) : random.one([1, 2, ALWAYS, ALWAYS])
    file.unread.set(block, looks)
  }
}

/** What a later start doesn't have, although the disk had it. */
function goneIn({ paths, whole, alone }: AfterCut, later: View): string[] {
  const had = whole!.has
  const gone = paths.filter(
    (path) => had.get(path) !== -Errno.IO && had.get(path) !== later.has.get(path),
  )
  // Each of the two trees lacks as many nodes, and not the same ones. Then either is right.
  const [one, other] = alone.map(({ mount }) => mount.disk.index.tree.missing().count)
  const isTie = one === other && one! > 0
  const isOther = alone.some(({ lost }) => gone.every((path) => lost.has(path)))
  return isTie && isOther && gone.every((path) => later.lost.has(path)) ? [] : gone
}

const SAVED = "/later"
/** False when the save has found a newer record than the start. Then a page opens the volume anew. */
function isSaved(store: Mounted["store"]): boolean {
  try {
    return store.sync() === 0
  } catch (error) {
    if (error instanceof Outdated) return false
    throw error
  }
}
/** Some saves. Returns the files that are safe. */
function saveSome({ store, disk }: Mounted, random: Random): string[] {
  const saves = random.chance(0.6) ? 1 : 2 + random.below(8)
  const safe: string[] = []
  for (let i = 0; i < saves; i++) {
    const path = `${SAVED}${i}`
    const isPut = putNumber(store, path) > 0
    if (random.chance(0.2)) disk.step()
    if (!isSaved(store)) return safe
    if (isPut) safe.push(path)
  }
  return safe
}

/** What is wrong with a start in which some blocks can't be read, and with those after it. */
function faultsOf(cut: AfterCut, random: Random): string[] {
  const file = new UnreadFile(cut.file)
  chooseUnread(file, random, cut.wanted)
  const unread = Array.from(file.unread, (one) => one.join(" for ")).join(" and ")
  const isPassing = !file.isByReads && Array.from(file.unread.values()).every((one) => one < LOOKS)
  const faults: string[] = []
  const say = (what: string): void => void faults.push(`${unread}: ${what}`)
  /** Another gap than the one that the disk had before. */
  const tellsOfLoss = (mount: Mounted): boolean => !["", cut.whole!.loss].includes(lossIn(mount))
  /** Everything can be read now. */
  const look = (left: UnreadFile, isTold: boolean, safe: readonly string[], when: string): void => {
    left.unread.clear()
    const mount = start(left)
    if (mount instanceof Error) return say(`${when} stays closed: ${mount.message}`)
    const view = viewOf(mount, cut.paths)
    const gone = isTold || tellsOfLoss(mount) ? [] : goneIn(cut, view)
    if (gone.length > 0) say(`${when} lacks ${gone.length} files, and nobody has heard of it`)
    const lacks = safe.filter((path) => numberIn(mount.store, path) < 0)
    if (lacks.length > 0) say(`${when} lacks what was saved later: ${lacks}`)
  }

  const mount = start(file)
  if (mount instanceof Error) {
    if (!(mount instanceof Unreadable) || isPassing) say(`stays closed: ${mount.message}`)
    look(file, false, [], "the start after a closed one")
    return faults
  }
  const isTold = tellsOfLoss(mount)
  if (random.chance(0.3)) numbersIn(mount, cut.paths)
  mount.disk.checkpointAt = random.chance(0.6) ? NEVER : 1 << (12 + random.below(6))
  const safe = saveSome(mount, random)
  look(new UnreadFile(new MemoryFile(file)), isTold, safe, "a new start")
  for (let i = 0; i < 2; i++) {
    const end = random.below(file.steps.length)
    const left = cutAt({ file, nodes: new Set() }, random, end)
    look(new UnreadFile(left), isTold, [], `a start after a cut at ${end}`)
  }
  return faults
}

/** What is wrong with a start that can read everything. */
function faultsWhole({ whole, alone }: AfterCut): string[] {
  if (!whole) return alone.length > 0 ? ["one record alone opens, and both together don't"] : []
  const better = alone.filter(
    ({ group, lost }) =>
      group >= whole.group &&
      lost.size < whole.lost.size &&
      Array.from(lost).every((path) => whole.lost.has(path)),
  )
  const later = alone.filter(
    ({ group, loss }) => group > whole.group && (whole.loss === "" || whole.loss === loss),
  )
  return better
    .map(({ lost }) => `it lacks ${whole.lost.size} files, and one record alone ${lost.size}`)
    .concat(later.map(({ group }) => `it goes back to ${whole.group}, and one alone has ${group}`))
}

const CUTS = 14
const DRAWS = 5
const cutOf = (seed: number, cut: number): number => seed * 1000 + cut
const drawOf = (seed: number, cut: number, draw: number): number => cutOf(seed, cut) * 10 + draw

/** Found by chance. In each of them a start gave something up, and nobody heard of it. */
const FOUND = [
  ["the newest record can't be read, and the older tree lacks nodes", 36, 7, 4],
  ["a record can't be read after a loss, and the other tree lacks nodes", 200_009, 10, 2],
  ["an old commit can't be read where a new log begins", 100_057, 10, 3],
  ["the same, and the device doesn't give it for all of a start", 300_072, 11, 1],
] as const
test.each(FOUND)("nothing is given up in silence: %s", (_, seed, cut, draw) => {
  const left = afterCut(storyOf(seed)!, randomFrom(cutOf(seed, cut)))!
  expect(faultsOf(left, randomFrom(drawOf(seed, cut, draw)))).toEqual([])
})

const SEEDS = 4
function faultsIn(seed: number, cut: number, left: AfterCut): string[] {
  const name = `${seed}/${cut}`
  const faults = faultsWhole(left).map((one) => `${name}: ${one}`)
  if (!left.whole) return faults
  const draws = Array.from({ length: DRAWS }, (_, draw) =>
    faultsOf(left, randomFrom(drawOf(seed, cut, draw))).map((one) => `${name}/${draw}: ${one}`),
  )
  return faults.concat(draws.flat())
}
test("what a start can't read is still there later, or a page hears of it, whatever a cut has left", () => {
  let cuts = 0
  for (let seed = 1; seed <= SEEDS; seed++) {
    const story = storyOf(seed)
    if (!story) continue
    expect(story.isStuck).toBe(false)
    for (let cut = 0; cut < CUTS; cut++) {
      const left = afterCut(story, randomFrom(cutOf(seed, cut)))
      if (!left) continue
      cuts++
      expect(faultsIn(seed, cut, left)).toEqual([])
    }
  }
  // Without any such cut this says nothing.
  expect(cuts).toBeGreaterThan(SEEDS)
}, 120_000)
