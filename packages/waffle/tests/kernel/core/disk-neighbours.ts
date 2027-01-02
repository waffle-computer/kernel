/** Consecutive lookups may bring more names into spare rows or exchange
 * older names of this directory for them. Other directories keep their rows. */
import type { NamesInRust } from "../../../kernel/core/disk/names.ts"
import { LOAD_HASH } from "../../../kernel/tables/store.ts"
import { Unreadable } from "../../../store/disk/disk-file.ts"
import { Item } from "../../../store/disk/items.ts"
import { DIRECTORY, Folder } from "./away-folder.ts"
import { CREATE, Volume } from "./disk-volume.ts"
import type { Cases, Findings } from "./findings.ts"
import { link, rename, unlink } from "./programs.ts"

function cold(f: Findings, count: number, volume?: Volume) {
  const folder = new Folder(f, count, String, volume)
  const { row, names } = folder
  const { disk } = folder.volume
  const cookies = Array.from(names.keys())
  const bring = (i: number): number => disk.names.bring(row, LOAD_HASH, names.get(cookies[i]!)!)
  folder.letNamesGo()
  folder.make()
  return { folder, bring, cookies }
}

function failedRead(f: Findings, error: Error): void {
  const { folder, bring, cookies } = cold(f, 7)
  f.equal("the first name", bring(0), 0)
  const { tree } = folder.volume.disk.index
  const scan = tree.scanFile.bind(tree)
  let reads = 0
  tree.scanFile = (file, kind, arg, visit) => {
    if (kind === Item.INODE && ++reads === 3) throw error
    scan(file, kind, arg, visit)
  }
  f.equal("the request", bring(1), 0)
  tree.scanFile = scan
  f.isTrue("the failed read was tried", reads >= 3)
  f.isTrue("the incomplete batch stayed away", folder.table!.names.has(cookies[2]!))
  f.isTrue("the unreadable name stayed away", folder.table!.names.has(cookies[3]!))
  f.equal("the next name is still readable", bring(2), 0)
  f.equal("asked for it later", bring(3), 0)
  f.isTrue("no further read-ahead", folder.table!.names.has(cookies[4]!))
  folder.isRight("after the failed read")
  const { room } = folder.volume.disk.names as NamesInRust
  room.forget(folder.file)
  f.equal("a first lookup after forgetting the directory", bring(4), 0)
  f.equal("its next name", bring(5), 0)
  f.isTrue("reading ahead again", folder.names.has(cookies[6]!))
  folder.isRight("after reading ahead again")
}

/** With 256 file rows a batch can bring four neighbours. Leave room
 * for only three above the reserve, first in one table, then the other. */
function lastThree(f: Findings, links: boolean): void {
  const { folder, bring } = cold(f, 10, new Volume(256))
  const { h, core } = folder.volume
  const free = () => core.countFreeRows({ inodes: 256, entries: 512 })
  h.world.five.close(h.open("/file", CREATE))
  const reserve = links ? 64 : 32
  const remaining = (): number => (links ? free().entries : free().inodes)
  const taken = remaining() - reserve - 5
  for (let i = 0; i < taken; i++) {
    if (links) f.equal("another link", link(h, "/file", `/other${i}`), 0)
    else h.world.five.close(h.open(`/other${i}`, CREATE))
  }
  f.equal("the first name", bring(0), 0)
  f.equal("room for the request and three more", remaining(), reserve + 4)
  f.equal("the next name", bring(1), 0)
  f.equal("three neighbours", folder.names.size, 5)
  f.equal("the whole reserve", remaining(), reserve)
  folder.isRight("after taking just the spare rows")
}

export const neighbourCases: Cases = {
  "each neighbour uses a file row above the reserve"(f) {
    lastThree(f, false)
  },
  "each neighbour uses a name row above the reserve"(f) {
    lastThree(f, true)
  },
  "a second consecutive lookup brings up to 64 neighbours, including overlapping reads"(f) {
    const { folder, bring, cookies } = cold(f, 100)
    const { disk } = folder.volume
    const before = disk.names.brought
    f.equal("a lone lookup", bring(7), 0)
    f.equal("one name", folder.names.size, 1)
    f.equal("the next name", bring(8), 0)
    f.equal(
      "the following names",
      Array.from(folder.names.keys()).join(),
      cookies.slice(7, 73).join(),
    )
    f.equal("a stale question", bring(8), 0)
    f.equal("a name before them", bring(0), 0)
    f.equal("the next name before them", bring(1), 0)
    f.equal("no name came twice", disk.names.brought - before, 73)
    f.equal("the rest stay away", folder.table!.names.size, 27)
    folder.isRight("after two overlapping sets")
  },
  "neighbours never make room, even when just the requested name fits"(f) {
    const { folder, bring } = cold(f, 30, new Volume(256))
    const { h, core, disk } = folder.volume
    const free = core.countFreeRows({ inodes: 256, entries: 0 }).inodes
    for (let i = 0; i < free - 2; i++) h.world.five.close(h.open(`/other${i}`, CREATE))
    const before = disk.names.evicted
    f.equal("the first name", bring(0), 0)
    f.equal("one free row", core.countFreeRows({ inodes: 256, entries: 0 }).inodes, 1)
    f.equal("the requested name", bring(1), 0)
    f.equal("no neighbours", folder.names.size, 2)
    f.equal("no eviction", disk.names.evicted, before)
    folder.isRight("with no free row")
  },
  "neighbours trade only for older names of this folder under pressure"(f) {
    const { folder, bring, cookies } = cold(f, 80, new Volume(256))
    const { h, core } = folder.volume
    const free = (): number => core.countFreeRows({ inodes: 256, entries: 0 }).inodes
    // Four per batch with 256 rows. Leave 36 names here and 32 rows free.
    for (const index of [0, 1, 6, 11, 16, 21, 26, 31]) f.equal("read on", bring(index), 0)
    f.equal("names here", folder.names.size, 36)
    const taken = free() - 32
    for (let i = 0; i < taken; i++) h.world.five.close(h.open(`/other${i}`, CREATE))
    f.equal("a name below the reserve", bring(36), 0)
    f.equal("only one additional row taken", free(), 31)
    f.equal("four others exchanged", folder.names.size, 37)
    for (const cookie of cookies.slice(36, 41)) f.isTrue("a new name", folder.names.has(cookie))
    for (const cookie of cookies.slice(0, 4))
      f.isTrue("an older name", folder.table!.names.has(cookie))
    folder.isRight("after an exchange")
  },
  "a read error for a neighbour does not refuse the requested name"(f) {
    failedRead(f, new Unreadable(0, "one bad block"))
  },
  "an unexpected error during read-ahead does not end the disk Worker"(f) {
    failedRead(f, new Error("unexpected failure reading a neighbour"))
  },
  "a neighbour removed, renamed or replaced after the question cannot come again"(f) {
    const folder = new Folder(f, 8)
    const { core, h, disk } = folder.volume
    const hashes = Array.from(folder.names.values())
    folder.make()
    const first = { entry: 0, cookie: 0 }
    core.letSomeGo(folder.row, folder.file, 0, first, 0, 4, { inodes: 4, entries: 4 })
    f.equal("the first name", disk.names.bring(folder.row, LOAD_HASH, hashes[0]!), 0)
    const put = core.putOneName.bind(core)
    const fourth = `${DIRECTORY}/4`
    const fifth = `${DIRECTORY}/5`
    const moved = h.look(fifth).ino
    core.putOneName = (...args) => {
      const answer = put(...args)
      core.putOneName = put
      f.equal("removed", unlink(h, fourth), 0)
      f.equal("renamed", rename(h, fifth, fourth), 0)
      h.world.five.close(h.open(fifth, CREATE))
      return answer
    }
    f.equal("the request", disk.names.bring(folder.row, LOAD_HASH, hashes[1]!), 0)
    f.equal("the two remaining saved names came", folder.table!.names.size, 0)
    f.equal("the moved file", h.look(fourth).ino, moved)
    f.isTrue("another file", h.look(fifth).ino !== moved)
    folder.isRight("beside changes")
    f.equal("the save", disk.commit(), 0)
    folder.isRight("after the save")
  },
}
