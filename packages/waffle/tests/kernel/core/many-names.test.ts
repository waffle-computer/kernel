/** A cold tree, with only 64 rows to walk two paths at once. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { newWorker } from "../world.ts"
import { programTask } from "../processes.ts"
import { Program } from "./program.ts"
import { afterAll, expect, test } from "bun:test"
import { Errno, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import {
  Absent,
  Head,
  InodeField as I,
  LAST_FILE,
  PERMISSIONS,
} from "../../../kernel/tables/store.ts"
import { checkDisk } from "../audit/disk.ts"
import { check } from "../audit/store.ts"
import { chooseForFile } from "../scene.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { beside, mounted, type Mounted } from "../../store/mounted.ts"
import { LAST, numberedLog } from "../../store/numbered-log.ts"
import { Programs } from "../../store/programs.ts"

await chooseForFile(afterAll)
const FEW = { inodes: 64, pages: 192 }
const CREATE = OpenFlag.CREAT | OpenFlag.WRITE
const MOST = 80

function create(store: Programs, path: string): void {
  const fd = store.open(path, CREATE, 0o644)
  if (fd < 0) throw new Error(`${path}: ${fd}`)
  expect(store.close(fd)).toBe(0)
}
function folder(store: Programs, path: string, size: number): void {
  expect(store.mkdir(path, 0o755)).toBe(0)
  for (let i = 0; i < size; i++) create(store, `${path}/${i}`)
}
function pathOf(store: Programs, prefix: string, sizes: readonly number[]): string {
  let path = ""
  for (const [i, count] of sizes.entries()) {
    path += `/${prefix}${i}`
    folder(store, path, count)
  }
  return path
}

/** Count the questions, including those for room, and the directories that have had tables. */
class Calls {
  readonly tables = new Set<number>()
  questions = 0
  meanwhile = (): void => {}
  constructor(readonly volume: Mounted) {
    volume.store.onLoad = () => this.answer()
  }
  private answer(): void {
    const { disk } = this.volume
    if (++this.questions > MOST) throw new Error("the paths push each other out")
    disk.serveLoads()
    this.countTables()
    this.meanwhile()
  }
  countTables(): void {
    const { w, at } = this.volume.store
    for (let i = 1; i < w[Head.INODE_HIGH]!; i++) {
      const row = at.inode + i * I.WORDS
      if (w[row + I.ABSENT] === Absent.SOME) this.tables.add(w[row + I.FILE]!)
    }
  }
  check(): void {
    const { store, disk } = this.volume
    expect(check(store)).toEqual([])
    expect(checkDisk(store, disk)).toEqual([])
  }
}

function cold(
  make: (store: Programs) => void,
  pinned = 0,
  pages = FEW.pages,
  inodes = FEW.inodes,
): Calls {
  const file = new MemoryFile()
  const { store } = mounted(file, { ...FEW, inodes: 4096 })
  if (pinned) folder(store, "/held", pinned)
  make(store)
  expect(store.sync()).toBe(0)
  const calls = new Calls(mounted(file, { inodes, pages }))
  for (let i = 0; i < pinned; i++)
    expect(calls.volume.store.open(`/held/${i}`, OpenFlag.READ, 0)).toBeGreaterThan(0)
  calls.questions = 0
  return calls
}

const paths: readonly [string, number, number[], number[], number][] = [
  ["two with 20,000", 0, [156], [156], 8],
  ["two with 7,188", 0, [56], [56], 8],
  ["3,000 and 5,500", 0, [23], [43], 8],
  ["2,000 and 1,800 beside 5,000 open files", 39, [16], [14], 40],
  ["two paths ending in 2,000 beside 5,000 open files", 39, [3, 16], [1, 16], 40],
  ["two paths of three with 1,731 each", 2, [13, 13, 13], [13, 13, 13], MOST],
  ["two paths of fifteen, all cold", 0, Array(15).fill(2), Array(15).fill(2), MOST],
  ["55 rows in use", 52, [200], [200], 8],
  ["three rows left", 55, [200], [2], MOST],
]
for (const [about, pinned, left, right, limit] of paths)
  test(`rename and link between cold directories: ${about}`, () => {
    let a = ""
    let b = ""
    const calls = cold((store) => {
      a = pathOf(store, "a", left)
      b = pathOf(store, "b", right)
    }, pinned)
    const { store } = calls.volume
    expect(store.rename(`${a}/0`, `${b}/new`)).toBe(0)
    expect(calls.questions).toBeLessThanOrEqual(limit)
    if (limit === 8) expect(calls.tables.size).toBeLessThanOrEqual(2)
    calls.questions = 0
    expect(store.link(`${b}/1`, `${a}/back`)).toBe(0)
    expect(calls.questions).toBeLessThanOrEqual(limit)
    expect(store.stat(`${a}/0`, true, newStat())).toBe(-Errno.NOENT)
    expect(store.stat(`${b}/new`, true, newStat())).toBe(0)
    calls.check()
  })

test("a save during a listing leaves a whole directory alone with a sixteenth still free", () => {
  const calls = cold((store) => folder(store, "/icons", 55))
  const { store } = calls.volume
  create(store, "/output")
  const stat = newStat()
  expect(store.stat("/icons/0", true, stat)).toBe(0)
  expect(store.sync()).toBe(0)
  calls.countTables()
  expect(calls.tables.size).toBe(0)
  const before = calls.questions
  for (let i = 1; i < 55; i++) expect(store.stat(`/icons/${i}`, true, stat)).toBe(0)
  expect(calls.questions).toBe(before)
  calls.check()
})

test("a rename between large directories ends beside a reader of two small ones", () => {
  const calls = cold((store) => {
    for (const path of ["/p", "/q"]) folder(store, path, 16)
    for (const path of ["/a", "/b"]) folder(store, path, 156)
  }, 40)
  const { store, disk } = calls.volume
  const reader = beside(store)
  reader.onLoad = () => void disk.serveLoads()
  let turn = 0
  calls.meanwhile = () => {
    const path = turn++ % 2 === 0 ? "/p/0" : "/q/0"
    expect(reader.stat(path, true, newStat())).toBe(0)
  }
  expect(store.rename("/a/0", "/b/1")).toBe(0)
  expect(turn).toBeGreaterThan(1)
  calls.check()
})

test("three readers can take the last three rows until a rename gives up without changing either file", () => {
  // In the seed 6 case, let all three readers take new rows at every turn.
  const calls = cold((store) => {
    folder(store, "/a", 192)
    folder(store, "/b", 192)
  }, 56)
  const { store, disk } = calls.volume
  const readers = [2, 3, 4].map((worker) => {
    const reader = new Programs(newWorker(store.memory, store.at, worker, []), disk)
    reader.onLoad = () => void disk.serveLoads()
    return reader
  })
  const identity = (by: Programs, path: string): number => {
    const stat = newStat()
    expect(by.stat(path, true, stat)).toBe(0)
    return stat.ino
  }
  const from = "/a/191"
  const to = "/b/191"
  const source = identity(store, from)
  const target = identity(store, to)
  let questions = 0
  const read = (): void => {
    for (const [i, reader] of readers.entries()) {
      const folder = i === 1 ? "b" : "a"
      identity(reader, `/${folder}/${(questions * 3 + i) % 180}`)
    }
  }
  read()
  const answer = store.onLoad
  store.onLoad = () => {
    if (++questions > 4096) throw new Error("the call never ends")
    disk.serveLoads()
    read()
  }
  expect(store.rename(from, to)).toBe(-Errno.NOMEM)
  expect(questions).toBe(4096)
  store.onLoad = answer
  expect(identity(store, from)).toBe(source)
  expect(identity(store, to)).toBe(target)
  calls.check()
  expect(store.rename(from, to)).toBe(0)
  expect(identity(store, to)).toBe(source)
  calls.check()
})

test("a rename can use the last row while a removed directory awaits a save", () => {
  // With /m gone, the root, its three children and the 59 names below them
  // would fill all 63 usable rows. No save between the removal and the rename.
  const calls = cold((store) => {
    for (const path of ["/a", "/a/b", "/c", "/m", "/large"]) folder(store, path, 0)
    for (let i = 0; i < 58; i++) create(store, `/large/f${i}`)
  })
  const { store } = calls.volume
  expect(store.rmdir("/m")).toBe(0)
  calls.questions = 0
  expect(store.rename("/large/f0", "/a/new0")).toBe(0)
  expect(calls.questions).toBeLessThanOrEqual(8)
  expect(calls.tables.size).toBeLessThanOrEqual(2)
  expect(store.stat("/a/new0", true, newStat())).toBe(0)
  expect(store.stat("/large/f0", true, newStat())).toBe(-Errno.NOENT)
  calls.check()
})

for (const removed of [58, 59])
  test(`a rename saves ${removed} removals before its two names can push each other out`, () => {
    const calls = cold((store) => {
      folder(store, "/a", 100)
      folder(store, "/b", 100)
      folder(store, "/c", 0)
      folder(store, "/d", 0)
      folder(store, "/g", removed)
    })
    const { store } = calls.volume
    for (let i = 0; i < removed; i++) expect(store.unlink(`/g/${i}`)).toBe(0)
    calls.questions = 0
    expect(store.rename("/a/0", "/b/1")).toBe(0)
    expect(calls.questions).toBeLessThanOrEqual(MOST)
    expect(store.stat("/a/0", true, newStat())).toBe(-Errno.NOENT)
    expect(store.stat("/b/1", true, newStat())).toBe(0)
    calls.check()
  })

for (const [when, sameMount] of [
  ["on this mount", true],
  ["on the previous mount", false],
] as const)
  test(`a lookup that needs a save hears ENOSPC after the last commit ${when}`, () => {
    const file = numberedLog(LAST - (sameMount ? 2 : 1))
    const seed = mounted(file, { ...FEW, inodes: 256 }).store
    folder(seed, "/large", 100)
    seed.w[Head.NEXT_FILE] = LAST_FILE
    create(seed, "/large/last")
    expect(seed.sync()).toBe(0)

    const calls = new Calls(mounted(file, FEW))
    const { store, disk } = calls.volume
    if (sameMount) {
      expect(store.chmod("/", 0o700)).toBe(0)
      expect(store.sync()).toBe(0)
    }
    expect(disk.log.group).toBe(LAST)
    // Row zero, the root and /large leave 61 rows. Only a save can free one of them.
    for (let i = 0; i < FEW.inodes - 3; i++) expect(store.chmod(`/large/${i}`, 0o600)).toBe(0)
    expect(calls.tables.size).toBe(1)
    const stat = newStat()
    expect(store.stat("/large/last", true, stat)).toBe(-Errno.NOSPC)
    expect(disk.isRefusing).toBe(true)
    expect(disk.isGathering).toBe(false)
    expect(store.sync()).toBe(-Errno.NOSPC)
    expect(store.stat("/large/0", true, stat)).toBe(0)
    expect(stat.mode & PERMISSIONS).toBe(0o600)
    calls.check()

    const after = mounted(
      file.crashed(() => false),
      FEW,
    ).store
    expect(after.stat("/large/last", true, stat)).toBe(0)
    expect(stat.ino).toBe(LAST_FILE)
    expect(after.stat("/large/0", true, stat)).toBe(0)
    expect(stat.mode & PERMISSIONS).toBe(0o644)
  })

test("a deep rename can free the rows held by unsaved files", () => {
  const calls = cold((store) => {
    folder(store, "/a", 3)
    folder(store, "/b", 3)
    for (const top of ["/c", "/d"]) {
      for (const path of [top, top + "/0", top + "/0/0", top + "/0/0/0"]) folder(store, path, 0)
      create(store, top + "/0/0/0/0")
    }
    folder(store, "/g", 0)
  })
  const { store } = calls.volume
  for (let i = 0; i < 54; i++) create(store, `/g/${i}`)
  calls.questions = 0
  expect(store.rename("/c/0/0/0/0", "/d/0/0/0/0")).toBe(0)
  expect(calls.questions).toBeLessThanOrEqual(MOST)
  calls.check()
})

for (const change of ["write", "chmod"] as const)
  test(`a rename can save files changed by ${change} after a save while open`, () => {
    const calls = cold((store) => {
      folder(store, "/a", 100)
      folder(store, "/b", 100)
      folder(store, "/held", 58)
    })
    const { store } = calls.volume
    const handles = Array.from({ length: 58 }, (_, i) =>
      store.open(`/held/${i}`, OpenFlag.WRITE, 0),
    )
    expect(handles.every((fd) => fd > 0)).toBe(true)
    expect(store.write(handles[0]!, Uint8Array.of(1), 0)).toBe(1)
    expect(store.sync()).toBe(0)
    for (const [i, fd] of handles.entries()) {
      if (change === "write") expect(store.write(fd, Uint8Array.of(2), 0)).toBe(1)
      else expect(store.chmod(`/held/${i}`, 0o600)).toBe(0)
      expect(store.close(fd)).toBe(0)
    }
    calls.questions = 0
    expect(store.rename("/a/0", "/b/1")).toBe(0)
    expect(store.stat("/a/0", true, newStat())).toBe(-Errno.NOENT)
    expect(store.stat("/b/1", true, newStat())).toBe(0)
    calls.check()
  })

// Of 64 rows, 54 open files leave a sixteenth free, but 56 do not.
for (const [pinned, rows] of [
  [54, 64],
  [56, 64],
  [448, 512],
] as const)
  test(`a writer beside ${pinned} open files does not cause repeated saves for name rows`, () => {
    const calls = cold((store) => folder(store, "/large", 2000), pinned, FEW.pages, rows)
    const { store, disk } = calls.volume
    const writer = beside(store)
    const handle = writer.open("/held/0", OpenFlag.WRITE, 0)
    expect(handle).toBeGreaterThan(0)
    const before = disk.names.evicted
    const putDown = disk.putDown.bind(disk)
    let saves = 0
    disk.putDown = () => {
      saves++
      putDown()
    }
    store.onLoad = () => void disk.serveLoads()
    for (let i = 0; i < 1000; i++) {
      expect(writer.write(handle, Uint8Array.of(i), 0)).toBe(1)
      expect(store.stat(`/large/${2 * i}`, true, newStat())).toBe(0)
    }
    expect(saves).toBeLessThanOrEqual(1 + Math.floor((disk.names.evicted - before) / 32))
    expect(writer.close(handle)).toBe(0)
    expect(store.sync()).toBe(0)
    expect(checkDisk(store, disk)).toEqual([])
  })

test("a write below the source can finish while a rename waits for both paths", () => {
  const calls = cold((store) => {
    folder(store, "/a", 35)
    folder(store, "/a/b", 1)
    folder(store, "/large", 35)
  })
  const { store, disk } = calls.volume
  const writer = beside(store)
  writer.onLoad = () => void disk.serveLoads()
  calls.meanwhile = () => create(writer, "/a/b/d")
  expect(store.rename("/a/0", "/large/0")).toBe(0)
  expect(store.stat("/a/b/d", true, newStat())).toBe(0)
  calls.check()
})

for (const [projects, modules] of [
  [6, 14],
  [11, 7],
] as const)
  test(`${projects} projects each keep a large directory below node_modules`, () => {
    const calls = new Calls(mounted(new MemoryFile(), FEW))
    const { store } = calls.volume
    for (let project = 0; project < projects; project++) {
      const root = `/p${project}`
      folder(store, root, 0)
      folder(store, `${root}/node_modules`, modules)
      folder(store, `${root}/node_modules/icons`, 24)
      calls.questions = 0
    }
    create(store, "/elsewhere")
    expect(store.sync()).toBe(0)
    calls.countTables()
    expect(calls.tables.size).toBeGreaterThan(0)
    calls.check()
  })

test("an open disk with the name in its tree answers a hash without asking the device for its size", () => {
  class OpenFile extends MemoryFile {
    isLost = false
    sizes = 0
    override getSize(): number {
      this.sizes++
      return super.getSize()
    }
  }
  const file = new OpenFile()
  const seed = mounted(file, { ...FEW, inodes: 512 }).store
  folder(seed, "/large", 200)
  expect(seed.sync()).toBe(0)
  const calls = new Calls(mounted(file, FEW))
  const { store } = calls.volume
  expect(store.stat("/large/0", true, newStat())).toBe(0)
  const sizes = file.sizes
  calls.questions = 0
  for (let i = 1; i <= 20; i++) expect(store.stat(`/large/${i * 3}`, true, newStat())).toBe(0)
  expect(calls.questions).toBe(20)
  expect(file.sizes).toBe(sizes)
  calls.check()
})

test("missing names in a large directory need no disk question", () => {
  const calls = cold((store) => folder(store, "/many", 400))
  const { store } = calls.volume
  expect(store.stat("/many/399", true, newStat())).toBe(0)
  expect(calls.tables.size).toBe(1)
  calls.questions = 0
  for (let i = 0; i < 1000; i++)
    expect(store.stat(`/many/x${i}`, true, newStat())).toBe(-Errno.NOENT)
  expect(calls.questions).toBe(0)
  calls.check()
})

test("a second name of an open file needs no free file row", () => {
  const calls = cold((store) => {
    folder(store, "/large", 100)
    expect(store.link("/large/0", "/large/again")).toBe(0)
  })
  const { store } = calls.volume
  const held: number[] = []
  for (let i = 0; i < FEW.inodes; i++) {
    const fd = store.open(`/large/${i}`, OpenFlag.READ, 0)
    if (fd === -Errno.NOMEM) break
    expect(fd).toBeGreaterThan(0)
    held.push(fd)
  }
  expect(held.length).toBeGreaterThan(50)
  expect(held.length).toBeLessThan(FEW.inodes)
  expect(store.stat("/large/again", true, newStat())).toBe(0)
  for (const fd of held) expect(store.close(fd)).toBe(0)
  calls.check()
})

test("a lookup fetches both names of a colliding pair", () => {
  const [first, second] = ["/large/n32697", "/large/n1028031"]
  const calls = cold((store) => {
    folder(store, "/large", 100)
    create(store, first)
    create(store, second)
  })
  const { store } = calls.volume
  expect(store.unlink(first)).toBe(0)
  calls.questions = 0
  expect(store.stat(second, true, newStat())).toBe(0)
  expect(calls.questions).toBe(0)
  expect(store.stat(first, true, newStat())).toBe(-Errno.NOENT)
  expect(calls.tables.size).toBe(1)
  calls.check()
})

test("the same name can be reused a thousand times in a small and a large directory", () => {
  const { store, disk } = mounted(new MemoryFile(), FEW)
  folder(store, "/small", 5)
  folder(store, "/large", 400)
  for (const path of ["/small/again", "/large/again"]) {
    for (let i = 0; i < 1000; i++) {
      create(store, path)
      expect(store.unlink(path)).toBe(0)
    }
    expect(store.stat(path, true, newStat())).toBe(-Errno.NOENT)
  }
  expect(store.sync()).toBe(0)
  expect(checkDisk(store, disk)).toEqual([])
})

/** Each caller has its own bridge, stack and question. They let the disk answer once
 * per turn, in the same order each time. The cache holds eight small tables before
 * reclamation starts and sixteen at the hard limit. */
async function renames(count: number, names: number, pages: number): Promise<void> {
  const calls = cold(
    (store) => {
      for (let i = 0; i < count * 2; i++) folder(store, `/f${i}`, names)
    },
    0,
    pages,
  )
  const { store, disk } = calls.volume
  const waits = new Uint32Array(count)
  const one = async (i: number): Promise<number> => {
    const world = newWorker(store.memory, store.at, i, [])
    const h = new Hand(false).with(world)
    const program = new Program(h, undefined, undefined, async () => {
      if (++waits[i]! > MOST) throw new Error("renames displace one another")
      await Promise.resolve()
      disk.serveLoads()
      calls.countTables()
    })
    program.by = programTask(world.kernel)
    return program.promisedRename(`/f${2 * i}/0`, `/f${2 * i + 1}/1`)
  }
  const results = await Promise.all(Array.from({ length: count }, (_, i) => one(i)))
  if (pages === 32 && count === 8) {
    // Sixteen directories would need all 32 pages. Refusal is allowed past half the cache.
    expect(results).toContain(Errno.NOMEM)
    expect(results.every((answer) => answer === 0 || answer === Errno.NOMEM)).toBe(true)
  } else {
    expect(results).toEqual(Array(count).fill(0))
    expect(calls.tables.size).toBe(2 * count)
  }
  expect(Math.max(...waits)).toBeLessThanOrEqual(MOST)
  calls.check()
}
for (const [count, names, pages] of [
  [4, 160, 32],
  [2, 400, 32],
  [8, 160, 64],
  [8, 160, 32],
] as const)
  test(`${count} concurrent renames with ${pages} cache pages (${names} names)`, () =>
    renames(count, names, pages))
