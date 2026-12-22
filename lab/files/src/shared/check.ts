import { FileType, ROOT_INO } from "../store.ts"
import { DentryField as D, DentryFlag, DIRECT_PAGES, END, HandleField as H, FIRST_VOLUME, Head, INLINE_NAME_WORDS, InodeField as I, MountField, MountState, OverflowField, PAGE, PAGE_WORDS, PageField as P, PageState } from "./layout.ts"
import type { SharedDisk } from "./disk.ts"
import { slotOf } from "./disk.ts"
import { mountRow, volumeIn, volumesOf } from "./mounts.ts"
import type { SharedStore } from "./shared-store.ts"
import { ROOT_BLOCKS, SEGMENT_BLOCKS } from "./space.ts"

/** Every broken rule in the shared state. Holds the lock, so other Workers may go on running. */
export function check(store: SharedStore): string[] {
  store.lock.take()
  const bad = inspect(store)
  store.lock.drop()
  return bad
}
function inspect(store: SharedStore): string[] {
  const { w, at } = store
  const f = new Float64Array(store.memory, at.base * 4)
  const bad: string[] = []
  const say = (text: string): void => void (bad.length < 20 && bad.push(text))
  if (w[Head.UNDO] !== 0) say(`undo log has ${w[Head.UNDO]} entries`)
  if ((w[Head.NAMES]! & 1) !== 0) say("names are open")

  const chain = (what: string, head: number, table: number, words: number, link: number, limit: number): Set<number> => {
    const seen = new Set<number>()
    for (let i = w[head]!; i !== 0 && i !== END; i = w[table + i * words + link]!) {
      if (seen.has(i) || i < 0 || i >= limit) {
        say(`${what} list broken at ${i}`)
        break
      }
      seen.add(i)
    }
    return seen
  }
  const freeInodes = chain("free inode", Head.INODE_FREE, at.inode, I.WORDS, I.DIRTY, at.inodes)
  const freeDentries = chain("free dentry", Head.DENTRY_FREE, at.dentry, D.WORDS, D.NEXT, at.dentries)
  const freePages = chain("free page", Head.PAGE_FREE, at.pageTable, P.WORDS, P.NEXT, at.pages)
  const freeHandles = chain("free handle", Head.HANDLE_FREE, at.handle, H.WORDS, H.NEXT, at.handles)
  const dirtyInodes = chain("dirty inode", Head.DIRTY_INODES, at.inode, I.WORDS, I.DIRTY, at.inodes)
  const dirtyDentries = chain("dirty dentry", Head.DIRTY_DENTRIES, at.dentry, D.WORDS, D.DIRTY, at.dentries)
  const dirtyPages = chain("dirty page", Head.DIRTY_PAGES, at.pageTable, P.WORDS, P.NEXT, at.pages)

  const links = new Map<number, number>()
  const children = new Map<number, number>()
  const opens = new Map<number, number>()
  const inBuckets = new Set<number>()
  for (let b = 0; b <= at.bucketMask; b++) {
    for (let d = w[at.buckets + b]!; d !== 0; d = w[at.dentry + d * D.WORDS + D.BUCKET_NEXT]!) {
      if (inBuckets.has(d)) {
        say(`dentry ${d} twice in buckets`)
        break
      }
      inBuckets.add(d)
    }
  }
  const slots = new Set<number>()
  // No name leads to a directory while something is mounted on it, or to a volume that is being emptied.
  const hidden = volumesOf(w).flatMap((volume) => {
    const row = mountRow(volume)
    const isEnding = w[row + MountField.STATE] === MountState.ENDING
    const ino = w[row + (isEnding ? MountField.ROOT : MountField.COVERED)]!
    return isEnding && volumeIn(w, at, ino) !== volume ? [] : [ino]
  })
  const reached = new Set<number>([ROOT_INO].concat(hidden))
  const queue = [ROOT_INO].concat(hidden)
  while (queue.length > 0) {
    const dir = queue.pop()!
    const r = at.inode + dir * I.WORDS
    let previous = 0
    let cookie = 0
    let count = 0
    for (let d = w[r + I.FIRST]!; d !== 0; d = w[at.dentry + d * D.WORDS + D.NEXT]!) {
      const e = at.dentry + d * D.WORDS
      if (++count > at.dentries) {
        say(`directory ${dir} has a loop`)
        break
      }
      if (!inBuckets.has(d)) say(`dentry ${d} "${store.nameOf(d)}" of ${dir} is in no bucket`)
      if (freeDentries.has(d) || (w[e + D.LENGTH]! & DentryFlag.GONE) !== 0) say(`dentry ${d} of ${dir} is free or gone`)
      if (w[e + D.PARENT] !== dir) say(`dentry ${d} has parent ${w[e + D.PARENT]}, is in ${dir}`)
      if (w[e + D.PREVIOUS] !== previous) say(`dentry ${d} back link`)
      if (w[e + D.COOKIE]! <= cookie) say(`dentry ${d} cookie order`)
      cookie = w[e + D.COOKIE]!
      previous = d
      slots.add(d)
      const length = w[e + D.LENGTH]! & 0xffff
      if (length > INLINE_NAME_WORDS * 4) for (let s = w[e + D.NAME]!; s !== 0; s = w[at.dentry + s * D.WORDS + OverflowField.NEXT]!) slots.add(s)
      const child = w[e + D.CHILD]!
      links.set(child, (links.get(child) ?? 0) + 1)
      const mode = w[at.inode + child * I.WORDS + I.MODE]!
      if (mode === 0) say(`"${store.nameOf(d)}" names free inode ${child}`)
      if (mode >>> 16 !== FileType.DIR) {
        reached.add(child)
        continue
      }
      if (reached.has(child)) say(`directory ${child} has two names`)
      if (w[at.inode + child * I.WORDS + I.PARENT] !== dir) say(`directory ${child} parent link`)
      children.set(dir, (children.get(dir) ?? 0) + 1)
      reached.add(child)
      queue.push(child)
    }
    if (count !== w[r + I.COUNT]) say(`directory ${dir} counts ${w[r + I.COUNT]}, has ${count}`)
    if (previous !== w[r + I.LAST]) say(`directory ${dir} last`)
  }
  if (inBuckets.size !== [...inBuckets].filter((d) => w[at.dentry + d * D.WORDS + D.PARENT] !== 0).length) say("free dentry in a bucket")
  for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++) {
    const gone = (w[at.dentry + d * D.WORDS + D.LENGTH]! & DentryFlag.GONE) !== 0 && dirtyDentries.has(d)
    if (gone) {
      const length = w[at.dentry + d * D.WORDS + D.LENGTH]! & 0xffff
      slots.add(d)
      if (length > INLINE_NAME_WORDS * 4) for (let s = w[at.dentry + d * D.WORDS + D.NAME]!; s !== 0; s = w[at.dentry + s * D.WORDS + OverflowField.NEXT]!) slots.add(s)
    }
  }
  for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++) if (slots.has(d) === freeDentries.has(d)) say(`dentry slot ${d} ${freeDentries.has(d) ? "used and free" : "lost"}`)

  for (let h = 1; h < w[Head.HANDLE_HIGH]!; h++) {
    const ino = w[at.handle + h * H.WORDS]!
    if ((ino === 0) !== freeHandles.has(h)) say(`handle ${h} ${ino === 0 ? "lost" : "used and free"}`)
    if (ino !== 0) opens.set(ino, (opens.get(ino) ?? 0) + 1)
  }
  const pagesSeen = new Map<number, number>()
  const own = (page: number, ino: number): void => {
    if (page <= 0) return
    if (pagesSeen.has(page)) say(`page ${page} in ${pagesSeen.get(page)} and ${ino}`)
    pagesSeen.set(page, ino)
    if (freePages.has(page)) say(`page ${page} of ${ino} is free`)
    if ((w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.DROPPED) !== 0) say(`page ${page} of ${ino} is dropped`)
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    if ((w[r + I.SEQ]! & 1) !== 0) say(`inode ${ino} is open`)
    if (w[r + I.MODE] === 0) {
      if (!freeInodes.has(ino) && !dirtyInodes.has(ino)) say(`inode ${ino} lost`)
      continue
    }
    if (freeInodes.has(ino)) say(`inode ${ino} used and free`)
    if ((opens.get(ino) ?? 0) !== w[r + I.OPENS]) say(`inode ${ino} has ${opens.get(ino) ?? 0} handles, counts ${w[r + I.OPENS]}`)
    const isDirectory = w[r + I.MODE]! >>> 16 === FileType.DIR
    const named = links.get(ino) ?? 0
    const wanted = !isDirectory ? named : reached.has(ino) ? 2 + (children.get(ino) ?? 0) : 0
    if (w[r + I.NLINK] !== wanted) say(`inode ${ino} nlink ${w[r + I.NLINK]}, want ${wanted}`)
    if (!reached.has(ino) && w[r + I.OPENS] === 0 && w[Head.DYING] !== ino) say(`inode ${ino} has no name and no handle`)
    if (isDirectory) continue
    const pages = Math.ceil(f[(r + I.SIZE) >> 1]! / PAGE)
    for (let i = 0; i < DIRECT_PAGES; i++) {
      if (i >= pages && w[r + I.DIRECT + i] !== 0) say(`inode ${ino} has page ${i} past its end`)
      own(w[r + I.DIRECT + i]!, ino)
    }
    const map = (page: number, use: (entry: number) => void): void => {
      own(page, ino)
      if (page > 0) for (let i = 0; i < PAGE_WORDS; i++) use(w[at.page + page * PAGE_WORDS + i]!)
    }
    map(w[r + I.INDIRECT]!, (page) => own(page, ino))
    map(w[r + I.DOUBLE]!, (middle) => map(middle, (page) => own(page, ino)))
  }
  const used = new Map<number, number>()
  for (const ino of pagesSeen.values()) used.set(volumeIn(w, at, ino), (used.get(volumeIn(w, at, ino)) ?? 0) + 1)
  used.set(FIRST_VOLUME, volumesOf(w).reduce((sum, volume) => sum + (used.get(volume) ?? 0), 0))
  for (const volume of volumesOf(w).concat(FIRST_VOLUME)) {
    const counted = w[mountRow(volume) + MountField.PAGES]!
    if (counted !== (used.get(volume) ?? 0)) say(`volume ${volume} counts ${counted} pages, has ${used.get(volume) ?? 0}`)
  }
  for (const ino of dirtyInodes) if (volumeIn(w, at, ino) !== FIRST_VOLUME) say(`inode ${ino} of volume ${volumeIn(w, at, ino)} waits for the disk`)
  let waiting = 0
  for (let page = 1; page < w[Head.PAGE_HIGH]!; page++) {
    const dropped = (w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.DROPPED) !== 0 && !freePages.has(page)
    if (dropped) waiting++
    if (!pagesSeen.has(page) && !freePages.has(page) && !dropped) say(`page ${page} lost`)
  }
  let again = 0
  for (let page = w[Head.PAGE_AGAIN]!; page !== 0 && again <= at.pages; page = w[at.pageTable + page * P.WORDS + P.AGAIN]!, again++) {
    if (w[at.pageTable + page * P.WORDS + P.STATE] !== (PageState.DIRTY | PageState.DROPPED) || !dirtyPages.has(page)) say(`page ${page} is not one to take again`)
  }
  const unused = Array.from(dirtyPages).filter((page) => (w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.DROPPED) !== 0).length
  if (again !== unused) say(`${again} pages to take again, want ${unused}`)
  const left = at.pages - 1 - pagesSeen.size - waiting
  if (w[Head.PAGES_LEFT] !== left) say(`${w[Head.PAGES_LEFT]} pages left, want ${left}`)
  if (w[Head.DIRTY_PAGE_COUNT] !== dirtyPages.size) say(`${w[Head.DIRTY_PAGE_COUNT]} dirty pages, list has ${dirtyPages.size}`)
  return bad
}

/**
 * Every broken rule between memory, the disk Worker's own tables and the space it calls free. Only between commits.
 * `others` counts blocks that a test has taken for itself.
 */
export function checkDisk(store: SharedStore, disk: SharedDisk, others = 0): string[] {
  const { w, at } = store
  const bad: string[] = []
  const say = (text: string): void => void (bad.length < 20 && bad.push(text))
  const owners = new Map<number, string>()
  for (let ino = 1; ino < at.inodes; ino++) {
    const r = at.inode + ino * I.WORDS
    disk.places.each(ino, (index, block) => {
      if (owners.has(block)) say(`block ${block} is page ${index} of ${ino} and ${owners.get(block)}`)
      owners.set(block, `page ${index} of ${ino}`)
      if (w[r + I.MODE] === 0) return
      const slot = slotOf(w, at, r, index)
      if (slot !== 0 && w[slot]! < 0 && w[slot] !== -block) say(`page ${index} of ${ino} is at ${-w[slot]!}, saved at ${block}`)
    })
  }
  if (disk.space.contents !== owners.size + ROOT_BLOCKS + others) say(`${disk.space.contents} blocks in use, files have ${owners.size}`)
  const logs = disk.logSegments()
  for (const block of owners.keys()) if (logs.has(Math.floor(block / SEGMENT_BLOCKS))) say(`block ${block} lies in a log`)
  if (disk.space.logs !== logs.size) say(`${disk.space.logs} segments with logs, want ${logs.size}`)
  return bad
}
