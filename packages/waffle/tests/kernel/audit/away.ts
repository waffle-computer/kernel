/**
 * The tables of names that are only on the disk. They are read here in another way than the core does it: every place, and then the way
 * that leads there. Memory, table and disk have to agree about each name.
 */
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { Item } from "../../../store/disk/items.ts"
import { SavedName, TYPE_SHIFT } from "../../../store/log/records.ts"
import { bucketOf, hashOf } from "../../../kernel/tables/name-hash.ts"
import {
  Absent,
  AWAY_COOKIE,
  AWAY_FIRST_PAGE,
  AWAY_FULL,
  AWAY_FULL_OF,
  AWAY_GIVEN_UP,
  AWAY_HASH,
  AWAY_MOST_PAGES,
  AWAY_PAGES,
  AWAY_PLACES,
  AWAY_WORDS,
  DentryField as D,
  DentryFlag,
  FIRST_VOLUME,
  fileAt,
  Head,
  InodeField as I,
  MapPage,
  NAME_LENGTH,
  PAGE_WORDS,
} from "../../../kernel/tables/store.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { volumeIn } from "../../../kernel/tables/mounts.ts"
import type { Say, Tables } from "./tables.ts"

type Own = (page: number, ino: number, index: number) => void
interface Table {
  /** The pages that the names are in, by their numbers. */
  readonly pages: readonly number[]
  /** The hash of each name, by its cookie. */
  readonly names: ReadonlyMap<number, number>
}

/** What the table of a directory has. Undefined when its page of numbers can't be one. */
export function tableOf({ w, at }: Pick<Tables, "w" | "at">, ino: number): Table | undefined {
  const numbers = w[at.inode + ino * I.WORDS + I.AWAY]!
  if (!(numbers > 0 && numbers < at.pages)) return undefined
  const first = at.page + numbers * PAGE_WORDS
  const count = w[first + AWAY_PAGES]!
  if (count < 1 || count > AWAY_MOST_PAGES || Math.log2(count) % 1 !== 0) return undefined
  const pages = Array.from(w.subarray(first + AWAY_FIRST_PAGE, first + AWAY_FIRST_PAGE + count))
  if (pages.some((page) => !(page > 0 && page < at.pages))) return undefined
  const names = new Map<number, number>()
  for (const { hash, cookie } of placesOf(w, at.page, pages))
    if (cookie > 0) names.set(cookie, hash)
  return { pages, names }
}
function* placesOf(
  w: Int32Array,
  from: number,
  pages: readonly number[],
): Iterable<{ readonly place: number; readonly hash: number; readonly cookie: number }> {
  for (const [i, page] of pages.entries())
    for (let at = 0; at < AWAY_PLACES; at++) {
      const word = from + page * PAGE_WORDS + at * AWAY_WORDS
      const place = i * AWAY_PLACES + at
      yield { place, hash: w[word + AWAY_HASH]!, cookie: w[word + AWAY_COOKIE]! }
    }
}

/** What is wrong with the table of a directory, or with what its row says. `own` hears of each of its pages. */
export function checkTable(store: Tables, ino: number, own: Own, say: Say): void {
  const { w, at } = store
  const r = at.inode + ino * I.WORDS
  const hasTable = w[r + I.AWAY] !== 0
  if (hasTable !== (w[r + I.ABSENT] === Absent.SOME))
    say(`directory ${ino} has ${hasTable ? "a" : "no"} table, and says ${w[r + I.ABSENT]}`)
  if (!hasTable) {
    if (w[r + I.AWAY_COUNT] !== 0 || w[r + I.AWAY_USED] !== 0)
      say(`directory ${ino} has no table, and counts names in it`)
    return
  }
  const table = tableOf(store, ino)
  if (!table) return say(`directory ${ino} has a broken table at page ${w[r + I.AWAY]}`)
  const { pages, names } = table
  own(w[r + I.AWAY]!, ino, MapPage.AWAY)
  for (const [i, page] of pages.entries()) own(page, ino, MapPage.AWAY - AWAY_FIRST_PAGE - i)
  checkPlaces(store, ino, pages, say)
  if (names.size !== w[r + I.AWAY_COUNT])
    say(`the table of ${ino} counts ${w[r + I.AWAY_COUNT]} names, has ${names.size}`)
  for (const { cookie } of namesHere(store, ino))
    if (names.has(cookie)) say(`name ${cookie} of ${ino} is in memory and in the table`)
  for (const { cookie } of namesGone(store, ino))
    if (names.has(cookie)) say(`name ${cookie} of ${ino} is removed and can come back`)
}
/** Every name is where a search for it comes, and no search goes on for ever. */
function checkPlaces({ w, at }: Tables, ino: number, pages: readonly number[], say: Say): void {
  const places = Array.from(placesOf(w, at.page, pages))
  // A name begins at the same number as in the lists of names in memory, but without the directory.
  const table = { ...at, buckets: 0, bucketMask: places.length - 1 }
  const seen = new Set<number>()
  let used = 0
  for (const { place, hash, cookie } of places) {
    if (cookie === 0) continue
    used++
    if (cookie === AWAY_GIVEN_UP) continue
    if (cookie < 0) say(`the table of ${ino} has cookie ${cookie}`)
    if (seen.has(cookie)) say(`name ${cookie} of ${ino} is in the table twice`)
    seen.add(cookie)
    let way = bucketOf(table, hash, 0)
    while (way !== place && places[way]!.cookie !== 0) way = (way + 1) % places.length
    if (way !== place) say(`nobody finds name ${cookie} of ${ino} in the table`)
  }
  const counted = w[at.inode + ino * I.WORDS + I.AWAY_USED]
  if (used !== counted) say(`the table of ${ino} counts ${counted} places in use, has ${used}`)
  if (used * AWAY_FULL_OF > places.length * AWAY_FULL)
    say(`the table of ${ino} has ${used} of ${places.length} places in use`)
}
interface Name {
  readonly hash: number
  readonly cookie: number
}
/** The names of a directory that are in memory. */
function* namesHere({ w, at }: Tables, ino: number): Iterable<Name> {
  const seen = new Set<number>()
  let row = w[at.inode + ino * I.WORDS + I.FIRST]!
  while (row > 0 && row < at.dentries && !seen.has(row)) {
    seen.add(row)
    const entry = at.dentry + row * D.WORDS
    yield { hash: w[entry + D.HASH]!, cookie: w[entry + D.COOKIE]! }
    row = w[entry + D.NEXT]!
  }
}
/** Those that the disk may still have, until the next save. */
function* namesGone({ w, at }: Tables, ino: number): Iterable<Name> {
  for (let row = 1; row < w[Head.DENTRY_HIGH]!; row++) {
    const entry = at.dentry + row * D.WORDS
    const isGone = (w[entry + D.LENGTH]! & DentryFlag.GONE) !== 0 && w[entry + D.DIRTY] !== 0
    if (isGone && w[entry + D.PARENT] === ino)
      yield { hash: w[entry + D.HASH]!, cookie: w[entry + D.COOKIE]! }
  }
}

/** Between two saves: the disk has each name of a table, and somebody knows of each name that the disk has. */
export function checkAwayOnDisk(store: Tables, { index: { tree } }: SharedDisk, say: Say): void {
  const { w, at } = store
  const isSaved = (ino: number): boolean =>
    w[at.inode + ino * I.WORDS + I.MODE]! >>> TYPE_SHIFT === FileType.DIR &&
    w[at.inode + ino * I.WORDS + I.ABSENT] === Absent.SOME &&
    volumeIn(w, at, ino) === FIRST_VOLUME
  const visit = (ino: number): void => {
    const known = new Map(tableOf(store, ino)?.names)
    const isAway = new Set(known.keys())
    for (const names of [namesHere(store, ino), namesGone(store, ino)])
      for (const { cookie, hash } of names) known.set(cookie, hash)
    tree.scanFile(fileAt(w, at, ino), Item.NAME, 0, (_, kind, cookie, words, from, length) => {
      if (kind !== Item.NAME) return false
      const name = words.slice(from + SavedName.NAME, from + length)
      const hash = hashOf(name, words[from + SavedName.LENGTH]! & NAME_LENGTH)
      if (!known.has(cookie)) say(`the disk has name ${cookie} of ${ino}, and nobody knows of it`)
      else if (known.get(cookie) !== hash) say(`name ${cookie} of ${ino} has another hash`)
      isAway.delete(cookie)
      return true
    })
    for (const cookie of isAway) say(`name ${cookie} of ${ino} is in the table and not on the disk`)
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) if (isSaved(ino)) visit(ino)
}
