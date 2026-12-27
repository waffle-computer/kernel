/**
 * The words that a call has changed and that the view of `look/` does not tell, or not exactly. A written answer has them as they
 * are. So it has each word that `compare` sees, also when nobody has thought of it.
 */
import { differentWords, nextDifference, type Tables, watchAt } from "../compared-tables.ts"
import { digestOfWords } from "./look/bytes.ts"
import { Fields } from "./look/fields.ts"
import { isSameLook, type Look } from "./look/look.ts"
import { comparable, type Side } from "./side.ts"

/** What somebody sees of a system. After a stop nobody says who was woken in it. */
export interface Sight {
  readonly look: Look
  readonly woken?: string
}
/** A system, and how somebody sees it now. */
interface Seeing {
  readonly side: Side
  readonly sight: () => Sight
}
/** Everything that `compare` compares, as it was once. The tables are `comparable`. */
export interface Before {
  readonly tables: Tables
  /** Not there when a call was stopped since. No undo puts them back, and the tables may keep what `differentWords` says. */
  readonly blocks?: Int32Array
}
export const beforeOf = (side: Side): Required<Before> => ({
  tables: comparable(side.live),
  blocks: side.blocks(),
})

/** A word that has changed: what it is called, and where it is. */
interface Changed {
  readonly row: string
  readonly field: string
  readonly place: number
  readonly words: Int32Array
  readonly at: number
  readonly was: number
  readonly now: number
  /** What all of its row says now, because that can say what the word means. */
  readonly around: Int32Array
}
/** What `comparable` clears has its reason there, and what an undo may leave has it in `compared-tables.ts`. */
function* inTables(live: Tables, before: Tables, undone: boolean): Iterable<Changed> {
  const fields = new Fields(live.at)
  for (const { of, word, one, two } of differentWords(before, comparable(live), undone, Infinity)) {
    const [words, at] = of === "watches" ? watchAt(live, word) : [live[of], word]
    // The last watch has left that block, which is a change of how many there are.
    if (!words) continue
    const { table, row, field, place, all } = fields.at(of, words, at)
    yield { row: `${table} ${row}`, field, place, words, at, was: one, now: two, around: all }
  }
}
function* inBlocks(side: Side, before: Int32Array): Iterable<Changed> {
  const now = side.blocks()
  const { words, at: placeIn } = side.liveBlocks()
  const next = (from: number): number => nextDifference(before, now, from, now.length)
  for (let word = next(0); word < now.length; word = next(word + 1)) {
    const { table, row, place } = placeIn(word)
    yield {
      row: `${table} ${row}`,
      field: "Bytes",
      place,
      words,
      at: word,
      was: before[word]!,
      now: now[word]!,
      around: words.subarray(word, word + 1),
    }
  }
}
/** Words near each other in one field. Whoever tells the first ones and the last one tells all of them. */
type Stretch = readonly [Changed, ...Changed[]]
/** Text has words here and there that are the same as before. */
const NEAR = 16
function stretchesIn(all: Iterable<Changed>): Stretch[] {
  const stretches: [Changed, ...Changed[]][] = []
  for (const one of all) {
    const last = stretches.at(-1)?.at(-1)
    const isNext = last?.row === one.row && last.field === one.field && one.at - last.at <= NEAR
    if (isNext) stretches.at(-1)!.push(one)
    else stretches.push([one])
  }
  return stretches
}

const BYTES = [0xff, 0xff00, 0xff0000, 0xff000000] as const
function bitsOf(word: number): number[] {
  const bits: number[] = []
  for (let left = word; left !== 0; left &= left - 1) bits.push(left & -left)
  return bits
}
/** What a word could say instead. Of text it is enough to take back each byte, and of anything else each bit. */
function othersFor({ was, now }: Changed, isText: boolean): readonly number[] {
  const changed = was ^ now
  if (isText) return BYTES.filter((byte) => changed & byte).map((byte) => now ^ (changed & byte))
  // The view may say only that there is some number.
  return bitsOf(changed)
    .map((bit) => now ^ bit)
    .concat(now + 1, now - 1)
}
/**
 * Whether it is told what this word says: with something else there the view would not say the same, or the tables would break a
 * rule. A call that does something else on it changes a bit that was not to change, or the other way round, so an answer has it.
 */
function isExact(one: Changed, isText: boolean, scene: Seeing, after: Sight): boolean {
  const { words, at, now } = one
  // `comparable` says something else than what stands there, so nobody can try another word.
  if (words[at] !== now) return false
  try {
    return othersFor(one, isText).every((other) => {
      words[at] = other
      return isOther(scene, after) || scene.side.broken().length > 0
    })
  } finally {
    words[at] = now
  }
}
/** The view follows some lists that lead nowhere then. A rule says that better. */
function isOther({ sight }: Seeing, after: Sight): boolean {
  try {
    const { look, woken } = sight()
    return woken !== after.woken || !isSameLook(after.look, look)
  } catch {
    return false
  }
}
/** Up to so many words of a stretch are told one by one. */
const FEW = 4
function textOf(stretch: Stretch): string {
  if (stretch.length <= FEW)
    return stretch
      .map(({ field, place, was, now }) => {
        const name = place === 0 ? field : `${field} ${place}`
        return `${name} ${was} → ${now}`
      })
      .join(", ")
  const [{ field, place }] = stretch
  const sum = digestOfWords(Int32Array.from(stretch.flatMap(({ place, now }) => [place, now])))
  return `${field} ${place} to ${stretch.at(-1)!.place} #${sum}`
}
/** Finds them in all ways to run a case, and wherever it is stopped. The same change of a word in the same row is tried once. */
export class Untold {
  private readonly known = new Map<string, boolean>()
  /** A line for each row. */
  lines(scene: Seeing, { tables, blocks }: Before): readonly string[] {
    const { side } = scene
    const stretches = stretchesIn(inTables(side.live, tables, !blocks)).concat(
      blocks ? stretchesIn(inBlocks(side, blocks)) : [],
    )
    if (stretches.length === 0) return []
    let after: Sight | undefined
    const isTold = (one: Changed, isText: boolean): boolean => {
      const key = [
        one.row,
        one.field,
        one.place,
        one.was,
        one.now,
        digestOfWords(one.around),
      ].join()
      const known = this.known.get(key)
      if (known !== undefined) return known
      const isSaid = isExact(one, isText, scene, (after ??= scene.sight()))
      this.known.set(key, isSaid)
      return isSaid
    }
    const rows = new Map<string, string[]>()
    for (const stretch of stretches) {
      const some = new Set([stretch[0], stretch[1] ?? stretch[0], stretch.at(-1)!])
      const isText = stretch.length > FEW
      if (Array.from(some).every((one) => isTold(one, isText))) continue
      const { row } = stretch[0]
      rows.set(row, (rows.get(row) ?? []).concat(textOf(stretch)))
    }
    return Array.from(rows, ([row, texts]) => `${IN_TABLES}${row} ${texts.join(", ")}`)
  }
}
export const IN_TABLES = "in the tables: "
