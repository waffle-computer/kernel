/**
 * Which words could a call get wrong without anybody noticing? After the call each word that it has changed is put back alone, and
 * then gets another value. Each time the view of `look/` or a rule of the tables has to say something, or `look/left-out.ts` why
 * nobody has to.
 */
import { clearBehindEnds, copyOf, nextDifference, type Tables } from "../compared-tables.ts"
import type { Case } from "./case.ts"
import { Fields, type Named, type Part } from "./look/fields.ts"
import { LEFT_OUT, MAY_BE_HIGHER, type Meaning, MEANINGS } from "./look/left-out.ts"
import { changesOf, type Look } from "./look/look.ts"
import { comparable, type Version } from "./side.ts"
import { Scene, WAYS } from "./written.ts"

/** Words of one field are treated alike, so a few of them are enough. */
const MOST_OF_A_FIELD = 2
const PARTS: readonly Part[] = ["kernel", "store"]

/** A word that the call has changed, and what was in it before. */
interface Changed {
  readonly words: Int32Array
  readonly word: number
  readonly before: number
  readonly named: Named
}
/** Without those that differ from one try to the next, see `comparable`, and what is behind the end of a file. */
function* changedIn(live: Tables, before: Tables): Iterable<Changed> {
  const fields = new Fields(copyOf(live))
  const [one, two] = [comparable(before), comparable(live)]
  for (const tables of [one, two]) clearBehindEnds(tables)
  for (const part of PARTS)
    for (const word of differing(one[part], two[part]))
      if (live[part][word] !== before[part][word])
        yield { words: live[part], word, before: before[part][word]!, named: fields.at(part, word) }
}
function* differing(one: Int32Array, two: Int32Array): Iterable<number> {
  const next = (from: number): number => nextDifference(one, two, from, one.length)
  for (let word = next(0); word < one.length; word = next(word + 1)) yield word
}
/** All words that are worth a try: a few of each field, but for those that `look/left-out.ts` gives a reason for. */
function* worthTrying(all: Iterable<Changed>, reasons: typeof LEFT_OUT): Iterable<Changed> {
  const counts = new Map<string, number>()
  for (const changed of all) {
    const { table, field, isFree } = changed.named
    const name = nameOf(changed)
    const count = counts.get(name) ?? 0
    if (isFree || count === MOST_OF_A_FIELD || reasons[table]?.[field] !== undefined) continue
    counts.set(name, count + 1)
    yield changed
  }
}
const nameOf = ({ named: { table, field } }: Changed): string => `${table}: ${field}`
/** What somebody sees of a scene, and who was woken in it. */
interface Seen {
  readonly look: Look
  readonly woken: string
}
const seenOf = (scene: Scene): Seen => ({
  look: scene.look().look,
  woken: scene.woken().join(),
})
/** The rules come first, because the view follows lists that they have found whole. */
function isNoticed(scene: Scene, after: Seen): boolean {
  try {
    if (scene.side.broken().length > 0) return true
    const { look, woken } = seenOf(scene)
    return woken !== after.woken || changesOf(after.look, look).length > 0
  } catch {
    return true
  }
}
const ANY: Meaning = { isOther: (one, two) => one !== two, another: (value) => value + 1 }
/** The one before the call, and one more. Without those that nobody has to notice. */
function valuesFor({ words, word, before, named: { table, field } }: Changed): [number, string][] {
  const now = words[word]!
  const { isOther, another } = MEANINGS[table]?.[field] ?? ANY
  const more = another(now) === before ? another(before) : another(now)
  const values: [number, string][] = [
    [before, "as it was before"],
    [more, "one more"],
  ]
  const mayBeHigher = MAY_BE_HIGHER[table]?.[field] !== undefined
  return values.filter(([value]) => isOther(now, value) && !(mayBeHigher && value > now))
}
/** What can be wrong in one word without anybody noticing. */
function missedIn(changed: Changed, isSeen: () => boolean): string[] {
  const { words, word } = changed
  const now = words[word]!
  const missed = valuesFor(changed).filter(([value]) => {
    words[word] = value
    return !isSeen()
  })
  words[word] = now
  return missed.map(([, text]) => `${nameOf(changed)} ${text}`)
}
export async function unnoticed(
  version: Version,
  tried: Case,
  reasons = LEFT_OUT,
): Promise<{ found: string[]; count: number }> {
  let [found, count]: [string[], number] = [[], 0]
  for (const way of WAYS) {
    if (way.isShared !== (tried.needsThreads === true)) continue
    const scene = new Scene(version, tried, way)
    const { side } = scene
    const before = copyOf(side.live)
    await side.call()
    const [after, bad] = [seenOf(scene), side.broken()]
    // Then a rule would notice everything.
    if (bad.length > 0)
      return { found: bad.map((text) => `${way.name || "plain"}: ${text}`), count }
    for (const changed of worthTrying(changedIn(side.live, before), reasons)) {
      const missed = missedIn(changed, () => isNoticed(scene, after))
      found = found.concat(missed.map((text) => `${way.name || "plain"}: ${text}`))
      count++
    }
  }
  return { found, count }
}
