import {
  Head,
  InodeField as I,
  PageField as P,
  PageState,
  MountField,
  MountState,
  FIRST_VOLUME,
  MAX_VOLUMES,
  fileAt,
  isStaying,
  PAGE,
  PAGE_WORDS,
  DIRECT_PAGES,
  MapPage,
  ModeFlag,
} from "../../../kernel/tables/store.ts"
import { HandleField as H } from "../core.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import { volumeIn, volumesOf, mountRow, hasOwnRoom } from "../../../kernel/tables/mounts.ts"
import type { Say, Tables } from "./tables.ts"
import type { Lists } from "./lists.ts"
import { checkTable } from "./away.ts"
import { mappedInodes } from "./mapped-files.ts"
import { countOfMemory, hasFormerPages, type Tree } from "./names.ts"

function openCounts(store: Tables, { freeHandles }: Lists, say: Say) {
  const { w, at } = store
  const opens = new Map<number, number>()
  for (let h = 1; h < w[Head.HANDLE_HIGH]!; h++) {
    const ino = w[at.handle + h * H.WORDS]!
    if ((ino === 0) !== freeHandles.has(h))
      say(`handle ${h} ${ino === 0 ? "lost" : "used and free"}`)
    if (ino !== 0) opens.set(ino, (opens.get(ino) ?? 0) + 1)
  }
  // What is mounted counts as open.
  for (const volume of volumesOf(w))
    if (w[mountRow(volume) + MountField.STATE] === MountState.MOUNTED)
      opens.set(
        w[mountRow(volume) + MountField.ROOT]!,
        (opens.get(w[mountRow(volume) + MountField.ROOT]!) ?? 0) + 1,
      )
  for (const ino of mappedInodes(store)) opens.set(ino, (opens.get(ino) ?? 0) + 1)
  return opens
}

function checkLinks(
  { w, at }: Tables,
  { links, children, reached, absent }: Tree,
  { dying }: Lists,
  opens: ReadonlyMap<number, number>,
  ino: number,
  say: Say,
): void {
  const r = at.inode + ino * I.WORDS
  if ((opens.get(ino) ?? 0) !== w[r + I.OPENS])
    say(`inode ${ino} has ${opens.get(ino) ?? 0} handles, counts ${w[r + I.OPENS]}`)
  const isDirectory = w[r + I.MODE]! >>> TYPE_SHIFT === FileType.DIR
  const named = links.get(ino) ?? 0
  if (!isDirectory && w[r + I.NAMED] !== named)
    say(`inode ${ino} counts ${w[r + I.NAMED]} names in memory, has ${named}`)
  const isPartly = isDirectory ? w[r + I.ABSENT] !== 0 : absent > 0
  const directoryLinks = reached.has(ino) ? 2 + (children.get(ino) ?? 0) : 0
  const wanted = isDirectory ? directoryLinks : named
  if (isPartly ? w[r + I.NLINK]! < wanted : w[r + I.NLINK] !== wanted)
    say(`inode ${ino} nlink ${w[r + I.NLINK]}, want ${wanted}`)
  // Its names are in directories that are only on disk. The next commit sees it, and then it goes. Without the disk it stays.
  const isKnown = w[r + I.DIRTY] !== 0 || w[Head.DISK_GONE] !== 0
  const isLoose = isPartly && !isDirectory && w[r + I.NLINK]! > 0 && isKnown
  if (
    !isLoose &&
    !isStaying(w, at, ino) &&
    !reached.has(ino) &&
    w[r + I.OPENS] === 0 &&
    !dying.has(ino)
  )
    say(`inode ${ino} has no name and no handle`)
}

function recount(
  store: Tables,
  maps: number,
  memoryNames: number,
  used: Map<number, number>,
  { dirtyInodes }: Lists,
  say: Say,
): void {
  const { w, at } = store
  const { inodes, slots } = countOfMemory(store)
  const slotsUsed = slots + memoryNames
  if (w[Head.MEMORY_INODES] !== inodes)
    say(`${w[Head.MEMORY_INODES]} inodes of files in memory counted, there are ${inodes}`)
  if (w[Head.MEMORY_SLOTS] !== slotsUsed)
    say(`${w[Head.MEMORY_SLOTS]} slots of files in memory counted, there are ${slotsUsed}`)
  if (w[mountRow(FIRST_VOLUME) + MountField.MAPS] !== maps)
    say(
      `${w[mountRow(FIRST_VOLUME) + MountField.MAPS]} maps of files in memory counted, there are ${maps}`,
    )
  // The first row counts the pages of all others, except of those that have their own room.
  const common = volumesOf(w)
    .filter((volume) => !hasOwnRoom(w, volume))
    .concat(MAX_VOLUMES)
  used.set(
    FIRST_VOLUME,
    common.reduce((sum, volume) => sum + (used.get(volume) ?? 0), 0),
  )
  for (const volume of volumesOf(w).concat(FIRST_VOLUME)) {
    const counted = w[mountRow(volume) + MountField.PAGES]!
    if (counted !== (used.get(volume) ?? 0))
      say(`volume ${volume} counts ${counted} pages, has ${used.get(volume) ?? 0}`)
  }
  for (const ino of dirtyInodes)
    if (volumeIn(w, at, ino) !== FIRST_VOLUME)
      say(`inode ${ino} of volume ${volumeIn(w, at, ino)} waits for the disk`)
}

export function checkInodes(store: Tables, lists: Lists, tree: Tree, say: Say) {
  const { w, at } = store
  const { freePages, freeInodes, dirtyInodes } = lists
  const f = new Float64Array(store.memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const opens = openCounts(store, lists, say)
  const pagesSeen = new Map<number, number>()
  const used = new Map<number, number>()
  let maps = 0
  const own = (page: number, ino: number, index: number): void => {
    // Of a volume in memory, those that the disk Worker keeps count too.
    if (page === 0) return
    const volume = volumeIn(w, at, ino)
    used.set(volume, (used.get(volume) ?? 0) + 1)
    if (page < 0) return
    if (pagesSeen.has(page)) say(`page ${page} in ${pagesSeen.get(page)} and ${ino}`)
    pagesSeen.set(page, ino)
    const entry = at.pageTable + page * P.WORDS
    const owner = w[entry + P.INODE]
    const place = w[entry + P.INDEX]
    if (owner !== ino || place !== index)
      say(`page ${page} is number ${index} of ${ino}, and says ${place} of ${owner}`)
    if (freePages.has(page)) say(`page ${page} of ${ino} is free`)
    if ((w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.DROPPED) !== 0)
      say(`page ${page} of ${ino} is dropped`)
  }
  const checkMap = (ino: number, r: number): void => {
    const pages = hasFormerPages(store, ino) ? Infinity : Math.ceil(f[(r + I.SIZE) >> 1]! / PAGE)
    for (let i = 0; i < DIRECT_PAGES; i++) {
      if (i >= pages && w[r + I.DIRECT + i] !== 0) say(`inode ${ino} has page ${i} past its end`)
      own(w[r + I.DIRECT + i]!, ino, i)
    }
    const map = (page: number, index: number, use: (entry: number, i: number) => void): void => {
      own(page, ino, index)
      if (page > 0 && volumeIn(w, at, ino) !== FIRST_VOLUME) maps++
      if (page > 0) for (let i = 0; i < PAGE_WORDS; i++) use(w[at.page + page * PAGE_WORDS + i]!, i)
    }
    const mayHaveMore = (w[r + I.MODE]! & ModeFlag.RESERVED) !== 0
    const from = (first: number) => (page: number, i: number) => {
      if (page !== 0 && first + i >= pages && !mayHaveMore)
        say(`inode ${ino} has page ${first + i} past its end, and no mark for that`)
      own(page, ino, first + i)
    }
    map(w[r + I.INDIRECT]!, MapPage.FIRST, from(DIRECT_PAGES))
    map(w[r + I.DOUBLE]!, MapPage.MAPS, (middle, i) =>
      map(middle, MapPage.OTHERS - i, from(DIRECT_PAGES + (i + 1) * PAGE_WORDS)),
    )
  }
  /** Volumes in memory number their files together, and apart from the saved one. */
  const numbers = {
    saved: { next: w[Head.NEXT_FILE]!, files: new Set<number>() },
    memory: { next: w[Head.NEXT_MEMORY_FILE]! + 1, files: new Set<number>() },
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    if ((w[r + I.SEQ]! & 1) !== 0) say(`inode ${ino} is open`)
    // Whoever has it open would find another file there, or none.
    const holders = Math.max(w[r + I.OPENS]!, opens.get(ino) ?? 0)
    const isGoing = w[r + I.MODE] === 0 || lists.dying.has(ino)
    if (isGoing && holders > 0)
      say(`inode ${ino} is free or about to be, and ${holders} have it open`)
    if (w[r + I.MODE] === 0) {
      if (!freeInodes.has(ino) && !dirtyInodes.has(ino)) say(`inode ${ino} lost`)
      // A directory that is gone has its table until the disk knows.
      const hasTable = dirtyInodes.has(ino) && w[r + I.AWAY] !== 0
      if (hasTable) checkTable(store, ino, own, say)
      // Whoever gets the row for a new file counts on that. A link has its text in the first of these places.
      const rest = hasTable ? [] : [I.DIRECT, I.AWAY, I.AWAY_COUNT, I.AWAY_USED]
      if (rest.concat(I.INDIRECT, I.DOUBLE).some((place) => w[r + place] !== 0))
        say(`free inode ${ino} has something of a file`)
      continue
    }
    if (freeInodes.has(ino)) say(`inode ${ino} used and free`)
    if ((w[r + I.DIRTY] !== 0) !== dirtyInodes.has(ino))
      say(`inode ${ino} says wrongly whether the disk has it`)
    const file = fileAt(w, at, ino)
    const { next, files } = volumeIn(w, at, ino) === FIRST_VOLUME ? numbers.saved : numbers.memory
    if (file === 0 || file >= next || files.has(file))
      say(`inode ${ino} is file ${file}, the next one is ${next}`)
    files.add(file)
    const isDirectory = w[r + I.MODE]! >>> TYPE_SHIFT === FileType.DIR
    checkLinks(store, tree, lists, opens, ino, say)
    if (isDirectory) checkTable(store, ino, own, say)
    if (isDirectory || w[r + I.MODE]! >>> TYPE_SHIFT === FileType.LINK) continue
    checkMap(ino, r)
  }
  recount(store, maps, tree.memoryNames, used, lists, say)
  return pagesSeen
}
