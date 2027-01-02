import type { SharedDisk } from "../../../store/disk/disk.ts"
import { ROOT_BLOCKS, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { Head, InodeField as I, fileAt, FIRST_VOLUME, PAGE } from "../../../kernel/tables/store.ts"
import { volumeIn } from "../../../kernel/tables/mounts.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import { checkAwayOnDisk } from "./away.ts"
import { pageAt } from "./map.ts"
import { MOST_PROBLEMS, type Tables } from "./tables.ts"

/**
 * Every broken rule between memory, the disk Worker's own tables and the space it calls free. Only between commits.
 * `others` counts blocks that a test has taken for itself.
 */
export function checkDisk(store: Tables, disk: SharedDisk, others = 0): string[] {
  const { w, at } = store
  const bad: string[] = []
  const say = (text: string): void => void (bad.length < MOST_PROBLEMS && bad.push(text))
  const owners = new Map<number, string>()
  const own = (block: number, what: string): void => {
    if (owners.has(block)) say(`block ${block} is ${what} and ${owners.get(block)}`)
    owners.set(block, what)
  }
  const rows = new Map<number, number>()
  for (let row = 1; row < w[Head.INODE_HIGH]!; row++)
    if (w[at.inode + row * I.WORDS + I.MODE] !== 0 && volumeIn(w, at, row) === FIRST_VOLUME)
      rows.set(fileAt(w, at, row), row)
  disk.index.eachBlock((file, index, block) => {
    own(block, `page ${index} of ${file}`)
    const ino = rows.get(file)
    if (ino === undefined) return
    const r = at.inode + ino * I.WORDS
    const place = pageAt(store, r, index)
    if (place !== undefined && place < 0 && place !== -block)
      say(`page ${index} of ${ino} is at ${-place}, saved at ${block}`)
  })
  for (const block of disk.ownBlocks()) own(block, "names or metadata")
  if (disk.space.contents !== owners.size + ROOT_BLOCKS + others)
    say(`${disk.space.contents} blocks in use, want ${owners.size + ROOT_BLOCKS + others}`)
  const logs = disk.ownSegments()
  for (const block of owners.keys())
    if (logs.has(Math.floor(block / SEGMENT_BLOCKS))) say(`block ${block} lies in a log`)
  if (disk.space.logs !== logs.size) say(`${disk.space.logs} segments with logs, want ${logs.size}`)
  for (const problem of disk.index.problems()) say(problem)
  checkAwayOnDisk(store, disk, say)
  return bad.concat(checkPlaces(store, disk))
}

/** Every page of a file in memory that is not in the cache has a place of its own in the disk Worker, and no place is forgotten. */
function checkPlaces(store: Tables, { memory: { places } }: SharedDisk): string[] {
  const { w, at } = store
  const bad: string[] = []
  const sizes = new Float64Array(store.memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  let named = 0
  const look = (place: number, row: number, index: number): void => {
    if (place >= 0) return
    named++
    if (places.rowOf(-place) !== row || places.indexOf(-place) !== index)
      bad.push(`page ${index} of ${row} is not at place ${-place}`)
  }
  for (let row = 1; row < w[Head.INODE_HIGH]!; row++) {
    const r = at.inode + row * I.WORDS
    if (w[r + I.MODE]! >>> TYPE_SHIFT !== FileType.FILE || volumeIn(w, at, row) === FIRST_VOLUME)
      continue
    const last = Math.ceil(sizes[(r + I.SIZE) >> 1]! / PAGE)
    for (let index = 0; index < last; index++) {
      const place = pageAt(store, r, index)
      if (place !== undefined) look(place, row, index)
    }
  }
  if (named + w[Head.PLACES_LOST]! < places.used)
    bad.push(`${places.used} places in use, ${named} named and ${w[Head.PLACES_LOST]} lost`)
  return bad.slice(0, MOST_PROBLEMS)
}
