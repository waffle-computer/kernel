/** One word missing or wrong in a row beside the files: of a volume, a thread, a watch, a socket, or a page of a long write. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Making } from "../../../kernel/core/making.ts"
import { P as Proc, PROC_BASE, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import {
  Head,
  InodeField as I,
  MountField,
  PageField as P,
  PageState,
} from "../../../kernel/tables/store.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import {
  Link,
  Socket,
  SOCKET_BASE,
  Watch,
  WATCH_BASE,
  WATCH_LIST_BASE,
  WATCH_LISTS,
  Watching as Watched,
  WATCHING_BASE,
} from "../../../kernel/tables/rows.ts"
import { Change } from "../../../kernel/tables/watches.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { PLACES } from "../../../tooling/kernel-numbers.ts"
import { stopClock } from "../world.ts"
import { opened, stopped } from "./broken.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, fileRow, type Findings, runCases, whileCopying } from "./findings.ts"
import { mountOutside, openInFolder } from "./outside.ts"
import { BUFFER, Program } from "./program.ts"
import { mkdir, rename } from "./programs.ts"
import { secondThread } from "./relatives.ts"
import { Talker } from "./talker.ts"
import { chooseCore } from "./version.ts"
import { unmount } from "./volume-calls.ts"
import { Watching } from "./watching.ts"
import { WatchProgram } from "./watching-program.ts"

const MOUNTED = "/mounted"
/** Behind all tables, and on no list. */
const OUTSIDE = 0x3fff_fffc
const LONG_BYTES = 200_000
/** A volume has room for so many. */
const PAGES = 8

const mount = ({ world }: Hand): unknown =>
  world.root.make({ kind: Making.MOUNT, path: MOUNTED, mode: 0o755, pages: PAGES })
function mounted(): { h: Hand; volume: number } {
  const h = new Hand(false)
  mkdir(h, MOUNTED)
  mount(h)
  const { at, store } = h.world
  return { h, volume: store[at.inode + fileRow(h, MOUNTED) * I.WORDS + I.VOLUME]! }
}
const coreOf = ({ world }: Hand): RustCore => world.kernel.core as RustCore
function setInode(h: Hand, path: string, field: I, value: number): number {
  const { at, store } = h.world
  const row = path === "/" ? ROOT_INO : fileRow(h, path)
  store[at.inode + row * I.WORDS + field] = value
  return row
}

/** A file in memory only, so its row is free as soon as it has no name. */
const IN_MEMORY = `${MOUNTED}/a`
function withFile(): { h: Hand; row: number; word: (field: I) => number } {
  const { h } = mounted()
  h.world.root.put(IN_MEMORY, new Uint8Array(1))
  const row = fileRow(h, IN_MEMORY)
  return { h, row, word: (field) => h.world.at.inode + row * I.WORDS + field }
}
/** The next file gets this row. */
function freed(f: Findings): ReturnType<typeof withFile> {
  const it = withFile()
  const { root, store } = it.h.world
  f.equal("unlink", root.unlink(IN_MEMORY), 0)
  f.equal("the first free row", store[Head.INODE_FREE], it.row)
  return it
}
/** The row is on the list of those that wait to be freed. */
function reaped(f: Findings, { h, row }: ReturnType<typeof withFile>): void {
  h.world.store[Head.DYING] = row
  stopped(f, h, PLACES.InodeStillInUse, row, () => coreOf(h).reap())
}

const cases: Cases = {
  "a file is to be freed that has a name": (f) => reaped(f, withFile()),
  "a file is to be freed that is free already": (f) => reaped(f, freed(f)),
  "a new file gets a row that another one has"(f) {
    const { h, row, word } = freed(f)
    h.world.store[word(I.MODE)] = 1
    stopped(f, h, PLACES.InodeNotFree, row, () => h.open(IN_MEMORY, { flags: Open.CREAT }))
  },
  "a new file gets a row that somebody has open"(f) {
    const { h, row, word } = freed(f)
    h.world.store[word(I.OPENS)] = 1
    stopped(f, h, PLACES.InodeNotFree, row, () => h.open(IN_MEMORY, { flags: Open.CREAT }))
  },
  "an open file gets a handle that another one has"(f) {
    const { h } = withFile()
    const fd = h.open(IN_MEMORY)
    const { handle, node, inode, words } = opened(h, fd)
    f.equal("the close", h.world.five.close(fd), 0)
    f.equal("the first free handle", h.world.store[Head.HANDLE_FREE], handle)
    words[node] = inode
    stopped(f, h, PLACES.HandleNotFree, handle, () => h.open(IN_MEMORY))
  },
  "a handle is to be freed that is free already"(f) {
    const h = new Hand(false)
    const fd = 5
    openInFolder(h.world, mountOutside(h.world), { fd })
    const { handle, node, words } = opened(h, fd)
    words[node] = 0
    stopped(f, h, PLACES.HandleWithoutNode, handle, () => h.world.five.close(fd))
  },
  "a directory that is mounted on has no parent"(f) {
    const h = new Hand(false)
    mkdir(h, MOUNTED)
    const row = setInode(h, MOUNTED, I.PARENT, 0)
    stopped(f, h, PLACES.DirectoryWithoutParent, row, () => mount(h))
  },
  "a directory that is mounted on has no name"(f) {
    const h = new Hand(false)
    mkdir(h, MOUNTED)
    const row = fileRow(h, MOUNTED)
    setInode(h, "/", I.FIRST, 0)
    stopped(f, h, PLACES.DirectoryWithoutName, row, () => mount(h))
  },
  "a directory moves into one that has no parent"(f) {
    const h = new Hand(false)
    mkdir(h, "/moves")
    mkdir(h, "/into")
    const row = setInode(h, "/into", I.PARENT, 0)
    stopped(f, h, PLACES.DirectoryWithoutParent, row, () => rename(h, "/moves", "/into/there"))
  },
  "a datagram socket has nothing to read from"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const fd = talker.socket(Domain.INET4, SocketType.DGRAM)
    const { words } = h.world
    let socket = 0
    while (words[SOCKET_BASE + socket * Socket.WORDS + Socket.In] === 0) socket++
    words[SOCKET_BASE + socket * Socket.WORDS + Socket.In] = 0
    stopped(f, h, PLACES.SocketWithoutPipe, socket, () => talker.receive(fd))
  },
  "a thread ends that is not in its process"(f) {
    const h = new Hand(false)
    const second = secondThread(h)
    const other = new Program(h)
    other.by = second
    f.equal("its last call", other.endThread(), 0)
    h.world.words[PROC_BASE + h.task.slot * Proc.WORDS + Proc.NextThread] = 0
    stopped(f, h, PLACES.ThreadOutsideItsProcess, second.slot, () =>
      coreOf(h).end(second.slot, THREAD_OVER),
    )
  },
  "an epoll forgets a file whose watch is on a list that cannot be"(f) {
    const h = new Hand(false)
    const watching = new Watching(h)
    const [epoll, fd] = [watching.create(), new WatchProgram(h).eventfd(0)!]
    watching.control(epoll, Ctl.ADD, fd)
    const { words } = h.world
    let watch = 0
    const head = (): number => WATCH_BASE + watch * Watch.WORDS + Watch.Links + Link.Head
    while (words[head()] === 0) watch++
    words[head()] = OUTSIDE
    stopped(f, h, PLACES.WaitListOutsideTables, 0, () => new Program(h).close(fd))
  },
  "a watch on a file whose block is gone"(f) {
    const h = new Hand(false)
    const program = new WatchProgram(h)
    const fd = program.inotify()!
    const number = program.observe(fd, "/open/a", Change.WRITTEN)!
    f.isTrue("the watch", number > 0)
    const { words } = h.world
    const lists = words.subarray(WATCH_LIST_BASE, WATCH_LIST_BASE + WATCH_LISTS)
    const watch = lists.find((first) => first !== 0)! - 1
    words[WATCHING_BASE + Watched.Blocks] = 0
    stopped(f, h, PLACES.WatchWithoutBlock, watch, () => program.forget(fd, number))
  },
  "a long write has lost the pages that it has filled"(f) {
    const h = new Hand(false)
    const fd = h.open("/open/long", { flags: Open.CREAT, write: true })
    const program = new Program(h, 8)
    program.list([BUFFER, LONG_BYTES])
    const { at, store } = h.world
    let cut = 0
    const loseThem = (): void => {
      for (let row = at.pageTable; row < at.page; row += P.WORDS) {
        if ((store[row + P.STATE]! & PageState.HELD) === 0) continue
        if (store[row + P.AGAIN] !== 0) cut++
        store[row + P.AGAIN] = 0
      }
    }
    stopped(f, h, PLACES.HeldPagesMissing, 0, () =>
      whileCopying(() => void program.write(fd), loseThem),
    )
    f.isTrue("the write had more than one page", cut > 0)
  },
}
const all: Record<string, Cases[string]> = { ...cases }
for (const [what, field] of [
  ["name", MountField.NAME],
  ["directory", MountField.COVERED],
] as const)
  all[`a volume goes that has lost its ${what}`] = (f) => {
    const { h, volume } = mounted()
    h.world.store[mountRow(volume) + field] = 0
    stopped(f, h, PLACES.MountWithoutDirectory, volume, () => unmount(coreOf(h), MOUNTED))
  }
stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(all, () => false)
