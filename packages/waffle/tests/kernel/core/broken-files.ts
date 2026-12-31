/** One word missing or wrong in a live file. A closed descriptor still answers EBADF. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open, Whence } from "../../../kernel/abi/wire.ts"
import { F, FileKind, WORD_BYTES } from "../../../kernel/tables/layout.ts"
import { bucketOf, hashOf } from "../../../kernel/tables/name-hash.ts"
import { COMPUTED, DentryField as D, InodeField as I } from "../../../kernel/tables/store.ts"
import { Ioctl } from "../../../kernel/tables/termios.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { factsOfOpen } from "../../../kernel/core/facts-in-rust.ts"
import { newWorker, OTHER, stopClock } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { opened, stopped } from "./broken.ts"
import { coreNamed } from "./builds.ts"
import { FileRows } from "./file-rows.ts"
import { coreFile } from "./files.ts"
import { type Cases, fileRow, type Findings, runCases } from "./findings.ts"
import { OwnPage } from "./own-page.ts"
import { toRead } from "./polling.ts"
import { BUFFER, Program } from "./program.ts"
import { chmod, list, rename, setFlags, unlink } from "./programs.ts"
import { secondThread } from "./relatives.ts"
import { answering, chooseCore } from "./version.ts"
import { PLACES } from "../../../tooling/kernel-numbers.ts"

const FILE = "/open/a"
const DIRECTORY = "/open"
// The first gap in the numbers of /proc.
const UNKNOWN_PROC = COMPUTED + 26
/** Room for any number below 2⁵³, in whole words. */
const LONGEST_NUMBER = 16
const { EntryWithoutChild, InvalidOpenFileKind, FileWithoutHandle, HandleWithoutNode } = PLACES

/** Of the name that is this number. */
function hashOfNumber(number: number): number {
  const name = Buffer.alloc(LONGEST_NUMBER)
  const length = name.write(String(number))
  return hashOf(new Int32Array(name.buffer, name.byteOffset, LONGEST_NUMBER / WORD_BYTES), length)
}
type Call = (h: Hand, fd: number, program: Program) => unknown
function withBytes(p: Program): Program {
  p.list([BUFFER, 100])
  return p
}
const kinds: Record<string, Call> = {
  fdstat: (_h, fd, p) => p.fdstat(fd),
  fstat: (_h, fd, p) => p.fstat(fd),
  poll: (_h, fd, p) => p.poll(toRead(fd)),
  ioctl: (_h, fd, p) => p.ioctl(fd, Ioctl.FIONREAD),
  statfs: (_h, fd, p) => p.statfs(fd),
  seek: (_h, fd, p) => p.seek(fd, 0, Whence.END),
  read: (_h, fd, p) => withBytes(p).read(fd),
  pread: (_h, fd, p) => withBytes(p).readAt(fd, 0),
  write: (_h, fd, p) => withBytes(p).write(fd),
  pwrite: (_h, fd, p) => withBytes(p).writeAt(fd, 0),
  ftruncate: (_h, fd, p) => p.resize(fd, 1),
  close: (_h, fd, p) => p.close(fd),
}
const handles: Record<string, Call> = {
  fdstat: kinds.fdstat!,
  fstat: kinds.fstat!,
  ioctl: kinds.ioctl!,
  seek: kinds.seek!,
  statfs: kinds.statfs!,
  read: kinds.read!,
  pread: kinds.pread!,
  write: kinds.write!,
  pwrite: kinds.pwrite!,
  ftruncate: kinds.ftruncate!,
  sync: (_h, fd, p) => p.sync(fd),
  fchmod: (_h, fd, p) => p.fchmod(fd, 0o600),
  flags: (h, fd) => setFlags(h, fd, 0),
  list: (h, fd) => list(h, fd),
  relative: (h, fd) => h.open("a", { dir: fd }),
  close: kinds.close!,
}

const CHANGED_WITHOUT_LOCK = "a file changes under a reader that has the lock"
/** All that tell what a file says. Each comes to it in its own way, and takes the lock when it can't read it otherwise. */
const looks: Readonly<Record<string, (h: Hand) => () => unknown>> = {
  stat: (h) => () => h.stat(FILE),
  fstat: (h) => {
    const [fd, program] = [h.open(FILE), new Program(h)]
    return () => program.fstat(fd)
  },
  "the page": (h) => {
    const [fd, { core: page }] = [h.open(FILE), new OwnPage(h.world)]
    return () =>
      page.make(h.task.slot, (_, core, process) => {
        const told = factsOfOpen(core, core.caller(process), fd)
        return typeof told === "number" ? told : 0
      })
  },
}
/** What nobody can read: the mode of its row, by how much the row's sequence word went on, and what the kernel says of it. */
const unreadable = {
  // Whoever remembers the file asks again only when the word is another one.
  "is free": { mode: () => 0, more: 2, place: PLACES.FreeInode },
  "somebody has not finished": {
    mode: (now: number) => now,
    more: 1,
    place: PLACES.UnfinishedInode,
  },
} as const

const cases: Cases = {
  [CHANGED_WITHOUT_LOCK](f) {
    const h = new Hand(false)
    const { kernel, at, tasks, store } = h.world
    const inode = fileRow(h, FILE)
    const seq = at.inode + inode * I.WORDS + I.SEQ
    // Two more than before: a change that is over.
    const changes = (): void => void (store[seq] = store[seq]! + 2)
    const reader = newWorker(kernel.memory, at, OTHER, tasks, changes).with({ isForOneCall: false })
    stopped(f, h, PLACES.UnreadableInode, inode, () => new Hand(false).with(reader).stat(FILE))
  },
  "a parent is missing even on the locked walk"(f) {
    const h = new Hand(false)
    const { at, store } = h.world
    const directory = fileRow(h, DIRECTORY)
    store[at.inode + directory * I.WORDS + I.PARENT] = 0
    stopped(f, h, PLACES.DirectoryWithoutParent, directory, () => h.stat("/open/.."))
  },
  "the names in one bucket lead in a circle"(f) {
    const h = new Hand(false)
    const { at, store } = h.world
    const directory = fileRow(h, DIRECTORY)
    const names = new FileRows({ memory: h.world.kernel.memory, at, w: store })
    const entry = names.entryIn(directory, "a")
    store[entry + D.BUCKET_NEXT] = (entry - at.dentry) / D.WORDS
    const bucket = bucketOf(at, store[entry + D.HASH]!, directory)
    let other = 0
    while (bucketOf(at, hashOfNumber(other), directory) !== bucket) other++
    stopped(f, h, PLACES.TornPath, 0, () => h.stat(`${DIRECTORY}/${other}`))
  },
  "a file that needs contents has no source"(f) {
    const h = new Hand(false)
    const { at, store } = h.world
    const inode = fileRow(h, FILE)
    store[at.inode + inode * I.WORDS + I.AUX] = -1
    stopped(f, h, PLACES.InodeWithoutSource, inode, () => h.open(FILE))
  },
  "the inode of an open file has an undecodable type"(f) {
    const h = new Hand(false)
    const fd = h.open(FILE)
    const { words, start, inode } = opened(h, fd)
    words[start + I.MODE] = -1
    stopped(f, h, PLACES.InodeOfWrongType, inode, () => new Program(h).fdstat(fd))
  },
  "the file named by a FIFO is computed"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const fd = h.open(FIFO, { write: true })
    const { words, node, handle } = opened(h, fd, F.Aux)
    words[node] = COMPUTED
    stopped(f, h, PLACES.HandleWithWrongNode, handle, () => new Program(h).fstat(fd))
  },
}

const all: Record<string, (typeof cases)[string]> = { ...cases }
/** A call of a process with one thread first looks without the lock. With two it doesn't. */
type Damage = (f: Findings, h: Hand) => void
function damaged(what: string, damage: Damage): void {
  all[what] = (f) => damage(f, new Hand(false))
  all[`${what}, with threads`] = (f) => {
    const h = new Hand(false)
    secondThread(h)
    damage(f, h)
  }
}
for (const [name, call] of Object.entries(kinds)) {
  for (const kind of [0, -1]) {
    damaged(`${name} at a live file with kind ${kind}`, (f, h) => {
      const fd = h.open(FILE, { write: true })
      const p = new Program(h)
      const row = opened(h, fd)
      row.words[row.kind] = kind
      stopped(f, h, InvalidOpenFileKind, row.file, () => call(h, fd, p))
    })
  }
}
const writes: Record<string, Call> = {
  write: kinds.write!,
  pwrite: kinds.pwrite!,
  "write of nothing": (_h, fd, p) => p.write(fd),
}
for (const [name, call] of Object.entries(writes)) {
  for (const kind of [FileKind.Directory, FileKind.Image]) {
    damaged(`${name} to an open ${FileKind[kind]}, which nobody may write`, (f, h) => {
      const fd = h.open(FILE, { write: true })
      const p = new Program(h)
      const row = opened(h, fd)
      row.words[row.kind] = kind
      stopped(f, h, InvalidOpenFileKind, row.file, () => call(h, fd, p))
    })
  }
}
for (const [name, call] of Object.entries(handles)) {
  for (const missing of ["handle", "node"]) {
    if (name === "flags" && missing === "node") continue
    damaged(`${name} without the ${missing}`, (f, h) => {
      const isDirectory = name === "list" || name === "relative"
      const fd = isDirectory ? h.open(DIRECTORY) : h.open(FILE, { write: true })
      const p = new Program(h)
      const row = opened(h, fd)
      const handle = missing === "handle"
      row.words[handle ? row.target : row.node] = 0
      stopped(
        f,
        h,
        handle ? FileWithoutHandle : HandleWithoutNode,
        handle ? row.file : row.handle,
        () => call(h, fd, p),
      )
    })
  }
}
for (const [name, call] of Object.entries(handles)) {
  if (!["read", "pread", "write", "pwrite", "ftruncate"].includes(name)) continue
  for (const [what, mode] of Object.entries({ "a directory": 0o040755, "of no type": 0 }))
    damaged(`${name} of a file whose inode is ${what}`, (f, h) => {
      const fd = h.open(FILE, { write: true })
      const { words, start, inode } = opened(h, fd)
      words[start + I.MODE] = mode
      stopped(f, h, PLACES.InodeOfWrongType, inode, () => call(h, fd, new Program(h)))
    })
  damaged(`${name} of a file whose handle is for one of /proc`, (f, h) => {
    const fd = h.open(FILE, { write: true })
    const { words, node, handle } = opened(h, fd)
    words[node] = COMPUTED
    stopped(f, h, PLACES.HandleWithWrongNode, handle, () => call(h, fd, new Program(h)))
  })
}
const names: Readonly<Record<string, (h: Hand) => number>> = {
  stat: (h) => h.stat(FILE),
  open: (h) => h.open(FILE, { flags: Open.CREAT }),
  unlink: (h) => unlink(h, FILE),
  chmod: (h) => chmod(h, FILE, 0o600),
  rename: (h) => rename(h, FILE, "/open/b"),
}
for (const [name, call] of Object.entries(names)) {
  all[`a name without a child in ${name}`] = (f) => {
    const h = new Hand(false)
    const { at, kernel, store: w } = h.world
    const rows = new FileRows({ memory: kernel.memory, at, w })
    const entry = rows.entryIn(w[rows.entryIn(ROOT_INO, "open") + D.CHILD]!, "a")
    w[entry + D.CHILD] = 0
    stopped(f, h, EntryWithoutChild, (entry - at.dentry) / D.WORDS, () => call(h))
  }
}
for (const [name, call] of Object.entries(kinds)) {
  if (!["fdstat", "read", "pread"].includes(name)) continue
  all[`${name} of a file of /proc whose number means nothing`] = (f) => {
    const h = new Hand(false)
    h.addProc()
    const fd = h.open("/proc/self/comm")
    const row = opened(h, fd)
    row.words[row.node] = UNKNOWN_PROC
    stopped(f, h, PLACES.InvalidProcSubject, row.handle, () => call(h, fd, new Program(h)))
  }
}
for (const [who, prepare] of Object.entries(looks))
  for (const [what, { mode, more, place }] of Object.entries(unreadable))
    all[`${who} finds a file that ${what}`] = (f) => {
      const h = new Hand(false)
      const { at, store } = h.world
      const inode = fileRow(h, FILE)
      const look = prepare(h)
      const row = at.inode + inode * I.WORDS
      store[row + I.MODE] = mode(store[row + I.MODE]!)
      store[row + I.SEQ]! += more
      stopped(f, h, place, inode, look)
    }
all["a read of a file of /proc whose handle is for a stored file"] = (f) => {
  const h = new Hand(false)
  h.addProc()
  const fd = h.open("/proc/self/comm")
  const row = opened(h, fd)
  row.words[row.node] = fileRow(h, FILE)
  stopped(f, h, PLACES.HandleWithWrongNode, row.handle, () => kinds.read!(h, fd, new Program(h)))
}
stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
// The other build never stops in the middle of a look.
await runCases(all, (name) => name === CHANGED_WITHOUT_LOCK && !answering.isStepped)
