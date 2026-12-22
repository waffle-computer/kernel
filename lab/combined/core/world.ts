/** A small kernel without programs, on which a version of the five calls can be tried and compared with another. */
import { SLOW } from "../../abi/gate.ts"
import { newSeat } from "../../abi/placement.ts"
import { Guest } from "../../abi/wire.ts"
import { check } from "../../files/src/shared/check.ts"
import { DentryField as D, HandleField as H, Head, InodeField, type Layout, PAGE_WORDS, PageField } from "../../files/src/shared/layout.ts"
import { SharedStore } from "../../files/src/shared/shared-store.ts"
import { ROOT_INO, SOURCE_WORDS } from "../../files/src/store.ts"
import { auditFiles } from "../audit.ts"
import { CombinedCalls, Device, type Lifecycle } from "../calls.ts"
import { Files } from "../files.ts"
import { Kernel } from "../kernel/kernel.ts"
import { COMMAND_BASE, COMMAND_WORDS, DATA_BASE, F, FILE_BASE, FileKind, G, I, MAX_FILES, MAX_PIPES, MAX_PROCS, MAX_TERMINALS, MODULE_BASE, P, PIPE_BASE, PROC_BASE, ProcState, RING_BASE, T, TERMINAL_BASE, WORD_BYTES, WORKER_BASE } from "../kernel/layout.ts"
import { STARTED_FIELDS } from "../../late/commands.ts"
import { bufferOf, newMemory, storeLayout } from "../kernel/memory.ts"
import { SystemImage } from "../system-image.ts"
import { Task } from "../task.ts"
import type { Caller, FiveCalls, Version } from "./five.ts"

export const AT_CWD = -2
/** The Worker whose calls are tried, and one that recovers what it leaves. */
export const WORKER = 1
export const OTHER = 2
export interface User { readonly uid: number; readonly gid: number }
/** Root, the owner of `/home/u`, one of the same group, and a stranger. */
export const USERS: readonly User[] = [{ uid: 0, gid: 0 }, { uid: 1000, gid: 100 }, { uid: 1001, gid: 100 }, { uid: 1002, gid: 200 }]
export const LONG = "a-long-name-of-sixty-bytes-that-needs-more-than-one-slot-----"
export const TOOL = new Uint8Array(5000).fill(7)
const TOOL_ENTRY = { name: "tool", source: new Int32Array(SOURCE_WORDS).fill(1), paths: ["/bin/tool"], at: 0, size: TOOL.length }
const CHAIN = 45
const GUEST_PAGES = 1
const CACHE_PAGES = 256

export interface World extends Caller {
  readonly calls: CombinedCalls
  readonly words: Int32Array
  readonly at: Layout
  readonly kernel: Kernel
  readonly files: Files
  readonly tasks: Task[]
  readonly five: FiveCalls
}

/** Times are part of the tables, so the tests set the clock. */
export const clock = { now: 1_700_000_000_000 }
export function stopClock(): void {
  Date.now = () => clock.now
}

export const idle: Lifecycle = { exec: () => 0, spawn: () => 0, forkReserve: () => 0, willFork: () => {}, spawnThread: () => 0, cpuTime: () => 0, tick: () => 0, meteredCalls: 0 }
function toolImage(): SystemImage {
  const bytes = new SharedArrayBuffer(TOOL.length)
  new Uint8Array(bytes).set(TOOL)
  return new SystemImage({ entries: [TOOL_ENTRY], bytes })
}

const image = toolImage()

/** Its store runs `step` around every change of a word. */
class SteppedFiles extends Files {
  step: () => void = () => {}
  protected override set(address: number, value: number): void {
    this.step()
    super.set(address, value)
    this.step()
  }
  protected override mark(count: number): void {
    this.step()
    super.mark(count)
    this.step()
  }
}
/** What a Worker has: its own objects on the shared tables, and a program that calls. */
export function newWorker(version: Version, memory: WebAssembly.Memory, at: Layout, worker: number, tasks: Task[], step?: () => void): World {
  const shared = bufferOf(memory)
  const kernel = new Kernel(memory, at, worker)
  const files = new SteppedFiles(shared, at, worker + 1)
  if (step) {
    files.step = step
    kernel.chaos = step
  }
  const calls = new CombinedCalls(kernel, files, image, idle)
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: GUEST_PAGES }))
  const seat = newSeat(tasks[0]!)
  return { seat, guest, calls, at, words: kernel.words, kernel, files, tasks, five: version.start(calls, step)({ seat, guest }) }
}
/** `durable`: changes are noted for a disk Worker, though there is none. */
export function makeWorld(version: Version, durable = false): World {
  const at = storeLayout(CACHE_PAGES)
  const memory = newMemory(at)
  SharedStore.format(bufferOf(memory), at, durable)
  const tasks: Task[] = []
  const world = newWorker(version, memory, at, WORKER, tasks)
  furnish(world.files)
  for (const user of USERS) tasks.push(newTask(world.calls, user))
  world.seat.proc = tasks[0]!
  return world
}

export function newTask(calls: CombinedCalls, { uid, gid }: User): Task {
  const { kernel } = calls
  const slot = kernel.createHost(WORKER)
  // The steps before may have moved or removed it.
  if (calls.enter(slot, ROOT_INO, "/open") !== 0 && calls.enter(slot, ROOT_INO, "/") !== 0) throw new Error("no directory to work in")
  kernel.setProc(slot, P.Uid, uid)
  // It stands for a program, which gets no more than one.
  kernel.setProc(slot, P.IsPage, 0)
  kernel.setProc(slot, P.Gid, gid)
  return new Task(slot, kernel.proc(slot, P.Pid))
}

/** The mask as a program gets it: the quick way first. */
export function maskIn({ five, calls, seat, kernel }: World, how: number, set: number, old: number): number {
  const first = five.quickMask ? five.quickMask(how, set, old) : SLOW
  if (first === SLOW) return five.mask(how, set, old)
  if (calls.gone(seat.proc) || kernel.deliverable(seat.proc.slot)) throw new Error("the quick answer was not all there was to do")
  return first
}

function furnish(files: Files): void {
  for (const path of ["/bin", "/dev", "/etc", "/home/u/pub/deep/er", "/home/v", "/open/d", "/open/e", "/search", "/list"]) files.makeDirs(path)
  files.device("/dev/null", Device.NULL)
  files.device("/dev/tty", Device.TTY)
  files.imageFile("/bin/tool", TOOL_ENTRY.source, TOOL.length)
  const put = (path: string, mode: number, size: number): void => files.putNow(path, new Uint8Array(size).fill(size), mode)
  put("/etc/passwd", 0o644, 100)
  put("/etc/shadow", 0o600, 10)
  put("/home/u/file", 0o644, 9000)
  put("/home/u/ro", 0o444, 20)
  put("/home/u/group", 0o640, 30)
  put("/home/v/secret", 0o644, 5)
  put("/open/a", 0o666, 4096)
  put("/open/b", 0o666, 1)
  put(`/open/${LONG}`, 0o666, 3)
  put("/search/known", 0o644, 2)
  put("/list/seen", 0o644, 2)
  const links: Readonly<Record<string, string>> = {
    "/l1": "/etc/passwd", "/l2": "l1", "/loop1": "loop2", "/loop2": "/loop1", "/homel": "/home/u", "/up": "../home/./u/../v", "/nowhere": "/not/there",
    "/open/new": "made-through-a-link", "/open/slash": "/home/u/", "/open/self": "self/x",
  }
  for (const [path, target] of Object.entries(links)) files.symlink(target, ROOT_INO, path)
  for (let i = 0; i < CHAIN; i++) files.symlink(i === 0 ? "/etc/passwd" : `/chain${i - 1}`, ROOT_INO, `/chain${i}`)
  for (const path of ["/home/u", "/home/u/pub", "/home/u/pub/deep", "/home/u/file", "/home/u/ro", "/home/u/group"]) files.chown(ROOT_INO, path, 1000, 100)
  for (const path of ["/home/v", "/home/v/secret"]) files.chown(ROOT_INO, path, 1001, 100)
  const modes: Readonly<Record<string, number>> = { "/home/u": 0o750, "/home/v": 0o700, "/open": 0o777, "/open/d": 0o777, "/open/e": 0o755, "/search": 0o711, "/list": 0o744 }
  for (const [path, mode] of Object.entries(modes)) files.chmod(ROOT_INO, path, mode)
}

// ---- Comparing ----

const MOST = 12
const AFTER_TERMINALS = TERMINAL_BASE + MAX_TERMINALS * T.WORDS
const upTo = (count: number): number[] => Array.from({ length: count }, (_, i) => i)
/** All tables, without the data blocks of the kernel. */
export interface Tables { readonly at: Layout; readonly kernel: Int32Array; readonly store: Int32Array }
export function tablesOf({ words, at }: World): Tables {
  return { at, kernel: words.subarray(0, DATA_BASE / WORD_BYTES), store: words.subarray(at.base, at.base + at.page + at.pages * PAGE_WORDS) }
}
export function copyOf({ at, kernel, store }: Tables): Tables {
  return { at, kernel: kernel.slice(), store: store.slice() }
}
let restored = 0
/** Put the tables back. Version words go on, so that nobody takes what it remembers from in between for right. */
export function restore(into: Tables, { kernel, store }: Tables): void {
  into.kernel.set(kernel)
  into.store.set(store)
  restored += 2
  const { at } = into
  into.store[Head.NAMES]! += restored
  into.store[Head.MOVED]! += restored
  for (let ino = 0; ino < store[Head.INODE_HIGH]!; ino++) into.store[at.inode + ino * InodeField.WORDS + InodeField.SEQ]! += restored
}

interface Table {
  readonly name: string
  readonly of: "kernel" | "store"
  readonly from: number
  readonly rows: number
  readonly words: number
  /** Fields that mean nothing in a row which is free, as `isFree` says. */
  readonly idle?: readonly number[]
  readonly isFree?: (table: Int32Array, row: number) => boolean
  /** Fields that hold a time of day. */
  readonly times?: readonly number[]
}
/** A change that is finished by another Worker takes a time of its own. */
const TIMES = [InodeField.ATIME, InodeField.MTIME, InodeField.CTIME, InodeField.CONTENTS].flatMap((word) => [word, word + 1])
/** Of the head: how often something changed on names, and where. It only has to be even while nothing changes. */
function isVersion(at: Layout, word: number): boolean {
  if (word === Head.NAMES || word === Head.MOVED) return true
  return word >= at.inode && word < at.dentry && (word - at.inode) % InodeField.WORDS === InodeField.SEQ
}

/**
 * Every word that differs, by table, row and place. `undone`: one of them is what an undo left. Then words that nobody
 * looks at may differ, because a change need not note those: fields and times of free rows, where to look for one, how
 * often the disk was told, and which time was given out last.
 */
export function differences(a: Tables, b: Tables, undone = false): string[] {
  const { at } = a
  const tables: readonly Table[] = [
    { name: "globals", of: "kernel", from: 0, rows: 1, words: G.WORDS, idle: [G.FileHint, G.PipeHint], isFree: () => true },
    // Who gets the row next clears its descriptors up to the highest one that was used.
    { name: "process", of: "kernel", from: PROC_BASE, rows: MAX_PROCS, words: P.WORDS, idle: upTo(P.WORDS), isFree: (table, row) => table[row + P.State] === ProcState.Free },
    { name: "file", of: "kernel", from: FILE_BASE, rows: MAX_FILES, words: F.WORDS, idle: [F.Flags, F.Object, F.Aux], isFree: (table, row) => table[row + F.Kind] === FileKind.Free },
    { name: "pipe", of: "kernel", from: PIPE_BASE, rows: MAX_PIPES, words: I.WORDS, idle: upTo(I.WORDS), isFree: (table, row) => table[row + I.State] === 0 },
    { name: "workers and blocks", of: "kernel", from: WORKER_BASE, rows: 1, words: TERMINAL_BASE - WORKER_BASE },
    { name: "terminal", of: "kernel", from: TERMINAL_BASE, rows: MAX_TERMINALS, words: T.WORDS, idle: upTo(T.WORDS), isFree: (table, row) => table[row + T.State] === 0 },
    { name: "rest of the kernel", of: "kernel", from: AFTER_TERMINALS, rows: 1, words: COMMAND_BASE - AFTER_TERMINALS },
    { name: "command", of: "kernel", from: COMMAND_BASE, rows: MAX_PROCS, words: COMMAND_WORDS, times: STARTED_FIELDS },
    { name: "modules", of: "kernel", from: MODULE_BASE, rows: 1, words: RING_BASE / WORD_BYTES - MODULE_BASE },
    { name: "store head", of: "store", from: 0, rows: 1, words: Head.WORDS, idle: [Head.CHANGES, Head.DISK_WAKE, Head.LATEST, Head.LATEST + 1], isFree: () => true },
    { name: "bucket", of: "store", from: at.buckets, rows: at.bucketMask + 1, words: 1 },
    { name: "inode", of: "store", from: at.inode, rows: at.inodes, words: InodeField.WORDS, idle: TIMES, isFree: (table, row) => table[row + InodeField.MODE] === 0 },
    { name: "dentry", of: "store", from: at.dentry, rows: at.dentries, words: D.WORDS },
    { name: "handle", of: "store", from: at.handle, rows: at.handles, words: H.WORDS, idle: [H.FLAGS, H.OWNER, H.FLOCK, H.DIR_AT, H.POSITION, H.POSITION + 1], isFree: (table, row) => table[row + H.INODE] === 0 },
    { name: "page entry", of: "store", from: at.pageTable, rows: at.pages, words: PageField.WORDS, idle: [PageField.USED], isFree: () => true },
    { name: "page", of: "store", from: at.page, rows: Math.max(a.store[Head.PAGE_HIGH]!, b.store[Head.PAGE_HIGH]!), words: PAGE_WORDS },
  ]
  const bad: string[] = []
  for (const { name, of, from, rows, words, idle: free, isFree, times } of tables) {
    const [one, two] = [a[of], b[of]]
    for (let word = from; word < from + rows * words && bad.length < MOST; word++) {
      if (one[word] === two[word]) continue
      if (of === "store" && isVersion(at, word) && ((one[word]! | two[word]!) & 1) === 0) continue
      const field = (word - from) % words
      const row = word - field
      if (times?.includes(field)) continue
      if (undone && free?.includes(field) && isFree!(one, row) && isFree!(two, row)) continue
      bad.push(`${name} ${(row - from) / words}, word ${field}: ${one[word]} and ${two[word]}`)
    }
  }
  return bad
}
export function broken({ kernel, files }: World): string[] {
  return kernel.audit().concat(auditFiles(kernel, files), check(files))
}
