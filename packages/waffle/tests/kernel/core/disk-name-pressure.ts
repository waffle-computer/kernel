/** Reclamation under a small table budget. A program can use a file in
 * between any two holds of the disk lock. */
import { type NamesInRust, putGiven } from "../../../kernel/core/disk/names.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Absent, fileAt, InodeField as I, LOAD_HASH } from "../../../kernel/tables/store.ts"
import { readNames } from "../../../store/disk/saved-names.ts"
import { DIRECTORY, Folder } from "./away-folder.ts"
import { CREATE, Volume } from "./disk-volume.ts"
import type { Cases, Findings } from "./findings.ts"
import { link, mkdir } from "./programs.ts"

const FIRST = { entry: 0, cookie: 0 }
const ONE = { inodes: 1, entries: 1 }

function directory(volume: Volume, path: string) {
  const { h, disk, at } = volume
  mkdir(h, path)
  h.world.five.close(h.open(`${path}/file`, CREATE))
  const row = h.world.rowOf(path)
  const file = fileAt(h.world.store, at, row)
  const { room } = disk.names as NamesInRust
  return {
    make: () => room.table(row, file, row),
    ask: () => disk.names.asked(row),
    state: () => h.world.store[at.inode + row * I.WORDS + I.ABSENT],
  }
}

function underPressure(f: Findings, count: number, most: number) {
  const volume = new Volume(2048, 128, { atOnce: 16, tablePagesLimit: 2, tablePagesMost: most })
  const folder = new Folder(f, count, String, volume)
  const next = directory(volume, "/next")
  f.equal("saved", volume.disk.commit(), 0)
  const { room } = volume.disk.names as NamesInRust
  f.equal("the first table", room.table(folder.row, folder.file, 0), 0)
  const { core, h, disk } = volume
  return { folder, next, core, h, disk }
}

export const pressureCases: Cases = {
  "a save refills the reserve when links alone use up the name rows"(f) {
    const volume = new Volume(256)
    const { h, core, disk } = volume
    const folder = new Folder(f, 1, String, volume)
    const free = () => core.countFreeRows({ inodes: 256, entries: 512 })
    const before = free()
    // One short of a sixteenth of the 512 name rows.
    const count = before.entries - 31
    for (let i = 0; i < count; i++)
      f.equal("new link", link(h, `${DIRECTORY}/0`, `${DIRECTORY}/l${i}`), 0)
    f.equal("no file rows used", free().inodes, before.inodes)
    f.equal("name rows before saving", free().entries, 31)
    f.equal("saved", disk.commit(), 0)
    f.isTrue("an eighth of the name rows is free again", free().entries >= 64)
    folder.isRight("after saving the links")
  },
  "the last two directories asked for keep their tables when a third needs space"(f) {
    const volume = new Volume(256, 128, { tablePagesLimit: 4, tablePagesMost: 6 })
    const a = directory(volume, "/a")
    const b = directory(volume, "/b")
    const c = directory(volume, "/c")
    f.equal("saved", volume.disk.commit(), 0)
    f.equal("first table", a.make(), 0)
    f.equal("second table", b.make(), 0)
    a.ask()
    b.ask()
    f.equal("third table", c.make(), 0)
    f.equal("the previous one", a.state(), Absent.SOME)
    f.equal("the latest one", b.state(), Absent.SOME)
    f.isWhole(volume.h)
  },
  "a second link short of a name row asks for no file row"(f) {
    const folder = new Folder(f, 1)
    const { h, disk, core } = folder.volume
    const path = `${DIRECTORY}/0`
    f.equal("another name", link(h, path, "/also"), 0)
    f.equal("saved", disk.commit(), 0)
    const hash = Array.from(folder.names.values())[0]!
    folder.make()
    const result = core.letSomeGo(folder.row, folder.file, 0, FIRST, 0, 1, ONE)
    f.equal("only the name left", result.made.inodes, 0)
    // Another program took the last entry but returned it before the disk counted.
    const put = core.putOneName.bind(core)
    core.putOneName = () => {
      core.putOneName = put
      return -Errno.NOSPC
    }
    const count = core.countFreeRows.bind(core)
    let counted = false
    core.countFreeRows = (wanted) => {
      counted = true
      f.equal("no file row", wanted.inodes, 0)
      f.equal("one name row", wanted.entries, 1)
      return count(wanted)
    }
    f.equal("the name comes back", disk.names.bring(folder.row, LOAD_HASH, hash), 0)
    core.countFreeRows = count
    f.isTrue("the retry counted rows", counted)
    f.equal("the same file", h.world.rowOf(path), h.world.rowOf("/also"))
    folder.isRight("after a retry")
  },
  "a table that grew during reclamation counts at its new size if a name stays"(f) {
    const { folder, next, core, h, disk } = underPressure(f, 300, 4)
    for (let i = 300; i < 400; i++) h.world.five.close(h.open(`${DIRECTORY}/${i}`, CREATE))
    f.equal("saved", disk.commit(), 0)
    const install = core.awayThere.bind(core)
    let held = -1
    core.awayThere = (row, file, names) => {
      const done = install(row, file, names)
      if (done && row === folder.row) held = h.open(`${DIRECTORY}/399`)
      return done
    }
    // One index and two data pages now, so two more pages cannot fit in four.
    f.equal("the second table waits", next.make(), -Errno.NOMEM)
    core.awayThere = install
    f.isTrue("the last file is open", held >= 0)
    f.equal("data pages", folder.table?.pages.length, 2)
    f.equal("no second table", next.state(), Absent.NONE)
    h.world.five.close(held)
    folder.isRight("after the table grew")
  },
  "a table that was ready to leave is checked again after a file opens"(f) {
    const { folder, next, core, h } = underPressure(f, 30, 2)
    const batch = core.letSomeGo.bind(core)
    let held = -1
    core.letSomeGo = (...args) => {
      const part = batch(...args)
      core.letSomeGo = batch
      held = h.open(`${DIRECTORY}/29`)
      return part
    }
    f.equal("the second table waits", next.make(), -Errno.NOMEM)
    f.isTrue("the last file is open", held >= 0)
    f.equal("the first table stays", folder.word(I.ABSENT), Absent.SOME)
    h.world.five.close(held)
    f.equal("it can leave now", next.make(), 0)
    f.equal("the first table left", folder.word(I.ABSENT), Absent.ALL)
    folder.isRight("after closing")
  },
  "the last name brought in is the last to leave after a trip around the directory"(f) {
    const folder = new Folder(f, 8)
    const { h, disk, core } = folder.volume
    const { row, file } = folder
    const second = readNames(disk.index, file)[1]!
    const held = h.open(`${DIRECTORY}/0`)
    folder.make()
    const { next } = core.letSomeGo(row, file, 0, FIRST, 0, 2, ONE)
    f.isTrue("the second name left", folder.table!.names.has(second.cookie))
    putGiven(core.stage, 0, second, 0)
    f.isTrue("it comes back", core.putOneName(row, file, next) > 0)
    h.world.five.close(held)
    core.letSomeGo(row, file, 0, next, 0, 7, { inodes: 7, entries: 7 })
    f.equal("one name stays", folder.names.size, 1)
    f.isTrue("the most recent one", folder.names.has(second.cookie))
    folder.isRight("after a turn")
  },
}
