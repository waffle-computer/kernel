/**
 * A call looks for the file behind a descriptor while another thread closes it or puts another file there. Then another process opens a
 * file, and gets the row of the one before. The call is for the file before, or for what is at the descriptor now, and never for the
 * file of that process. Its position stays, and its kind, its rights and its volume count for nobody else. `between.ts` runs these.
 */
import { endProcess } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open, Whence } from "../../../kernel/abi/wire.ts"
import { Device } from "../../../kernel/abi/file-calls.ts"
import { Access, Errno, F, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { HandleField, Head } from "../../../kernel/tables/store.ts"
import { AT_CWD, type World } from "../world.ts"
import type { atEachStep } from "./between.ts"
import { EventProgram } from "./eventful-program.ts"
import { emptyMemory, PROGRAM_PAGES, Program } from "./program.ts"
import { bytesOf, moved, read, readAt, seek, write, writeAt } from "./programs.ts"
import { secondThread } from "./relatives.ts"
import { tallies } from "./version.ts"

const OWNER = 0
const MODE = 0o666
/** Each is longer than what a call wants, has a length of its own, and says in each byte whose it is. */
const OWN = { path: "/open/own", bytes: new Uint8Array(10).fill(1) }
const NEXT = { path: "/open/next", bytes: new Uint8Array(20).fill(2) }
const FOLDER = "/open/d"
/** In a volume in memory, so nobody has to save it. */
const FOREIGN = { path: `${FOLDER}/foreign`, bytes: new Uint8Array(30).fill(3) }
const [ZEROS, NOWHERE, NO_ROOM] = ["/dev/zero", "/dev/null", "/dev/full"] as const
const WANTED = 7

function openFor({ task, world: { by } }: Hand, path: string, access: Access): number {
  return by.open(task, AT_CWD, path, true, 0, access, 0, 0)
}
/** The end that reads. */
function pipeOf({ task, world: { by } }: Hand): number {
  return by.pipe(task)[0]
}
/** Where the next byte of an open file is, as its handle has it. */
export function positionAt({ store, at }: World, handle: number): number {
  const place = at.handle + handle * HandleField.WORDS + HandleField.POSITION
  return new Float64Array(store.buffer, store.byteOffset)[place >> 1]!
}
const epollOf = (h: Hand): number => new EventProgram(h).epoll() ?? -1

/** A call, and what the program hears of it when nothing comes in between. */
interface Use {
  readonly name: string
  /** What the program has open, unless it is `OWN`. */
  open?(h: Hand): number
  readonly before: string
  call(h: Hand, fd: number, position: (fd: number) => number): string
}
const failed = (errno: number): string => `errno ${errno}`
const toEnd: Use = {
  name: "lseek",
  before: `${OWN.bytes.length + WANTED}, and it is there`,
  call(h, fd, position) {
    const errno = seek(h, fd, WANTED, Whence.END)
    if (errno !== 0) return failed(errno)
    return `${moved(h)}, and it is ${position(fd) === moved(h) ? "there" : `at ${position(fd)}`}`
  },
}
const bytesOfOne = (whose: number, at: number): string =>
  `bytes ${Array(WANTED).fill(whose).join("")}, and it is at ${at}`
const reading = (name: string, end: number, call: (h: Hand, fd: number) => number): Use => ({
  name,
  before: bytesOfOne(1, end),
  call(h, fd, position) {
    const errno = call(h, fd)
    if (errno !== 0) return failed(errno)
    return `bytes ${bytesOf(h).join("")}, and it is at ${position(fd)}`
  },
})
const fromPosition = reading("read", WANTED, (h, fd) => read(h, fd, WANTED))
const fromPlace = reading("pread", 0, (h, fd) => readAt(h, fd, 0, WANTED))
const zeros = { open: (h: Hand) => h.open(ZEROS), before: bytesOfOne(0, 0) } as const
const zerosFromPosition: Use = { ...fromPosition, ...zeros, name: "read of a device" }
const zerosFromPlace: Use = { ...fromPlace, ...zeros, name: "pread of a device" }
const ofFolder: Use = {
  ...fromPosition,
  name: "read of a directory",
  open: (h) => h.open(FOLDER),
  before: failed(Errno.ISDIR),
}
const ofPipe: Use = {
  ...fromPlace,
  name: "pread of a pipe",
  open: pipeOf,
  before: failed(Errno.SPIPE),
}
const nothing: Use = {
  name: "read for no bytes",
  before: failed(0),
  call: (h, fd) => failed(read(h, fd, 0)),
}
const nothingOfWritten: Use = {
  ...nothing,
  name: "read for no bytes of a file that it may only write",
  open: (h) => openFor(h, OWN.path, Access.Write),
  before: failed(Errno.BADF),
}
const ofEpoll: Use = {
  ...fromPosition,
  name: "read of an epoll",
  open: epollOf,
  before: failed(Errno.INVAL),
}
/** Bytes that are written somewhere else, or nowhere, leave the position where it is. */
const written = (at: number): string => `${WANTED} bytes, and it is at ${at}`
const writingBy = (name: string, end: number, call: (h: Hand, fd: number) => number): Use => ({
  name,
  open: (h) => openFor(h, OWN.path, Access.Write),
  before: written(end),
  call(h, fd, position) {
    const errno = call(h, fd)
    return errno === 0 ? `${moved(h)} bytes, and it is at ${position(fd)}` : failed(errno)
  },
})
const writing = writingBy("write", WANTED, (h, fd) => write(h, fd, WANTED))
const writingAtPlace = writingBy("pwrite", 0, (h, fd) => writeAt(h, fd, 0, WANTED))
const writingOfDevice: Use = {
  ...writing,
  name: "write of a device",
  open: (h) => openFor(h, NOWHERE, Access.Write),
  before: written(0),
}
const writingOfDeviceToRead: Use = {
  ...writing,
  name: "write of a device that it may only read",
  open: (h) => h.open(NOWHERE),
  before: failed(Errno.BADF),
}
const writingNothing: Use = {
  ...writing,
  name: "write of no bytes",
  before: failed(0),
  call: (h, fd) => failed(write(h, fd, 0)),
}
const writingNothingToRead: Use = {
  ...writingNothing,
  name: "write of no bytes to a file that it may only read",
  open: (h) => h.open(OWN.path),
  before: failed(Errno.BADF),
}
const writingNothingAtPlace: Use = {
  ...writingNothing,
  name: "pwrite of no bytes",
  call: (h, fd) => failed(writeAt(h, fd, 0, 0)),
}
/** The disk has no room, so whoever waits for it hears that, and an answer of 0 was made up. */
const saved = (errno: number, times: number): string => `errno ${errno}, asked ${times} times`
const saving: Use = {
  name: "fsync",
  before: saved(Errno.IO, 1),
  call(h, fd) {
    const { store, wakes } = h.world
    const before = store[Head.SYNC_WANT]!
    const program = new Program(h, PROGRAM_PAGES, emptyMemory(PROGRAM_PAGES))
    program.onPark = () => {
      store[Head.SYNC_DONE] = store[Head.SYNC_WANT]!
      store[Head.SYNC_ERRNO] = Errno.IO
      wakes.diskAnswered()
    }
    const errno = program.sync(fd)!
    if (tallies.at(-1)?.calls.fd_sync?.missed !== 0) return "it goes on to TypeScript"
    return saved(errno, store[Head.SYNC_WANT]! - before)
  },
}

/** What the other thread puts at the descriptor. */
const nexts = {
  "another file": (h: Hand) => h.open(NEXT.path),
  "a file that it may only write": (h: Hand) => openFor(h, NEXT.path, Access.Write),
  "a pipe": pipeOf,
  "a pidfd": (h: Hand) => new EventProgram(h).pidfd(h.task.pid) ?? -1,
  "the same device, which it may only write": (h: Hand) => openFor(h, ZEROS, Access.Write),
  "a directory that is only a name": (h: Hand) => h.open(FOLDER, { flags: Open.PATH }),
} as const
/** What the other process opens, which gets the row. */
const foreigners = {
  "a file that is read": (h: Hand) => openFor(h, FOREIGN.path, Access.Read),
  "a file that is written": (h: Hand) => openFor(h, FOREIGN.path, Access.Write),
  "a directory": (h: Hand) => h.open(FOLDER),
  "a pipe": pipeOf,
  "an epoll": epollOf,
  "/dev/null, which is read": (h: Hand) => openFor(h, NOWHERE, Access.Read),
  "/dev/null, which is written": (h: Hand) => openFor(h, NOWHERE, Access.Write),
  "/dev/full, which is written": (h: Hand) => openFor(h, NO_ROOM, Access.Write),
} as const
type Foreigner = keyof typeof foreigners
/** They have no handle, and so no position. */
const WITHOUT_HANDLE: ReadonlySet<Foreigner> = new Set(["a pipe", "an epoll"])

interface Race {
  readonly use: Use
  /** Without it the other thread only closes the descriptor. */
  readonly next?: keyof typeof nexts
  /** What the program hears when that came before the call had the lock. */
  readonly after: string
  /** Otherwise a file that is read. */
  readonly foreigner?: Foreigner
}
const BADF = failed(Errno.BADF)
const ANOTHER = { next: "another file", after: bytesOfOne(2, WANTED) } as const
const ANOTHER_AT_PLACE = { next: "another file", after: bytesOfOne(2, 0) } as const
const WRITTEN = { foreigner: "a file that is written" } as const
const THE_SAME_DEVICE = {
  next: "the same device, which it may only write",
  after: BADF,
  ...WRITTEN,
} as const
const TO_ANOTHER = { next: "a file that it may only write", after: written(WANTED) } as const
const AT_PLACE_TO_ANOTHER = { next: "a file that it may only write", after: written(0) } as const
const NOTHING_TO_ANOTHER = { next: "a file that it may only write", after: failed(0) } as const
const races: readonly Race[] = [
  { use: toEnd, after: BADF },
  { use: toEnd, next: "another file", after: `${NEXT.bytes.length + WANTED}, and it is there` },
  { use: toEnd, next: "a pipe", after: failed(Errno.SPIPE) },
  { use: saving, after: saved(Errno.BADF, 0) },
  { use: saving, next: "another file", after: saved(Errno.IO, 1) },
  { use: saving, next: "a pipe", after: saved(Errno.INVAL, 0) },
  { use: fromPosition, after: BADF },
  { use: fromPosition, next: "a file that it may only write", after: BADF },
  { use: fromPosition, ...ANOTHER },
  { use: fromPosition, ...ANOTHER, ...WRITTEN },
  { use: fromPosition, ...ANOTHER, foreigner: "a directory" },
  { use: fromPosition, ...ANOTHER, foreigner: "an epoll" },
  { use: fromPosition, ...ANOTHER, foreigner: "/dev/null, which is read" },
  {
    use: fromPosition,
    next: "a directory that is only a name",
    after: BADF,
    foreigner: "a directory",
  },
  { use: fromPlace, after: BADF },
  { use: fromPlace, next: "a file that it may only write", after: BADF },
  { use: fromPlace, ...ANOTHER_AT_PLACE, ...WRITTEN },
  { use: fromPlace, ...ANOTHER_AT_PLACE, foreigner: "a directory" },
  { use: fromPlace, ...ANOTHER_AT_PLACE, foreigner: "a pipe" },
  { use: fromPlace, ...ANOTHER_AT_PLACE, foreigner: "/dev/null, which is read" },
  {
    use: fromPlace,
    next: "a directory that is only a name",
    after: BADF,
    foreigner: "a directory",
  },
  { use: zerosFromPosition, ...ANOTHER, ...WRITTEN },
  { use: zerosFromPosition, ...THE_SAME_DEVICE },
  { use: zerosFromPlace, ...ANOTHER_AT_PLACE, ...WRITTEN },
  { use: zerosFromPlace, ...THE_SAME_DEVICE },
  { use: ofFolder, ...ANOTHER, ...WRITTEN },
  { use: ofPipe, ...ANOTHER_AT_PLACE, ...WRITTEN },
  { use: ofPipe, next: "a pidfd", after: failed(Errno.INVAL), foreigner: "an epoll" },
  { use: ofEpoll, ...ANOTHER },
  { use: nothing, next: "another file", after: failed(0), ...WRITTEN },
  { use: nothing, next: "another file", after: failed(0), foreigner: "a directory" },
  { use: nothingOfWritten, next: "another file", after: failed(0) },
  { use: nothingOfWritten, next: "a file that it may only write", after: BADF },
  { use: writing, ...TO_ANOTHER, foreigner: "/dev/null, which is written" },
  { use: writing, ...TO_ANOTHER, foreigner: "/dev/null, which is read" },
  { use: writing, ...TO_ANOTHER, foreigner: "/dev/full, which is written" },
  { use: writing, ...TO_ANOTHER, foreigner: "an epoll" },
  { use: writingAtPlace, ...AT_PLACE_TO_ANOTHER, foreigner: "a pipe" },
  { use: writingAtPlace, ...AT_PLACE_TO_ANOTHER, foreigner: "an epoll" },
  { use: writingOfDevice, ...TO_ANOTHER },
  { use: writingOfDeviceToRead, ...TO_ANOTHER },
  { use: writingNothing, ...NOTHING_TO_ANOTHER },
  { use: writingNothing, ...NOTHING_TO_ANOTHER, foreigner: "an epoll" },
  { use: writingNothing, ...NOTHING_TO_ANOTHER, foreigner: "/dev/full, which is written" },
  { use: writingNothingAtPlace, ...NOTHING_TO_ANOTHER, foreigner: "an epoll" },
  { use: writingNothingToRead, ...NOTHING_TO_ANOTHER, ...WRITTEN },
]
/** What the other thread does afterwards. When it ends, the program looks as if it never had one. */
const Then = { Ends: "ends", GoesOn: "goes on" } as const
type Then = (typeof Then)[keyof typeof Then]

const FILE_THAT_IS_READ = "a file that is read"
function nameOf({ use, next, foreigner = FILE_THAT_IS_READ }: Race, then: Then): string {
  const act = next ? `puts ${next} there` : "closes the file"
  return `${use.name} while another thread ${act} and ${then}, and the row goes to ${foreigner}`
}
function tryRace(eachStep: typeof atEachStep, race: Race, then: Then, bad: string[]): string {
  const { use, next, after, foreigner = FILE_THAT_IS_READ } = race
  const name = nameOf(race, then)
  const h = new Hand(true)
  const { root, kernel } = h.world
  const isOpen = (fd: number): boolean => kernel.file(h.task.slot, fd) >= 0
  root.mount(FOLDER)
  root.device(ZEROS, Device.ZERO)
  root.device(NO_ROOM, Device.FULL)
  for (const { path, bytes } of [OWN, NEXT, FOREIGN]) root.put(path, bytes, MODE)
  const fd = use.open?.(h) ?? h.open(OWN.path)
  const theirs = next && nexts[next](h)
  if (fd < 0 || (theirs ?? 0) < 0) throw new Error(`${name}: ${fd} and ${theirs}`)
  const row = kernel.file(h.task.slot, fd)
  const helper = secondThread(h)
  let isReplaced = false
  let foreignHandle: number | undefined
  let times = 0
  const act = (other: Hand, hadLock: boolean): void => {
    // From then on it can have been about the file before.
    if (hadLock) return
    const { by, kernel } = other.world
    const errno =
      theirs === undefined ? by.close(helper, fd) : by.dup(helper, theirs, fd, true, false) - fd
    if (errno !== 0) throw new Error(`${name}: it stays`)
    // Then the program has it open once, as a file that nobody shares.
    if (theirs !== undefined && (by.close(helper, theirs) !== 0 || isOpen(theirs)))
      throw new Error(`${name}: the other number stays`)
    if (then === Then.Ends) endProcess(kernel, helper.slot, THREAD_OVER)
    const foreign = foreigners[foreigner](other)
    if (foreign < 0 || kernel.file(other.task.slot, foreign) !== row)
      throw new Error(`${name}: the row goes to nobody`)
    if (!WITHOUT_HANDLE.has(foreigner)) foreignHandle = kernel.fileWord(row, F.Target)
    isReplaced = true
    times++
  }
  const said = eachStep(name, h, OWNER, act, (step, position) => {
    isReplaced = false
    foreignHandle = undefined
    const heard = use.call(h, fd, position)
    const wanted = isReplaced ? after : use.before
    if (heard !== wanted) bad.push(`${name}, at step ${step}: ${heard} instead of ${wanted}`)
    const theirPosition = foreignHandle === undefined ? 0 : positionAt(h.world, foreignHandle)
    if (theirPosition !== 0)
      bad.push(`${name}, at step ${step}: the other process is at ${theirPosition}`)
  })
  if (times === 0) bad.push(`${name}: it never came to that`)
  return said
}
/**
 * `eachStep` is that of `between.ts`, which has these among its own. Each race runs with both ends: whether the call takes the lock for
 * other threads shows when they go on, and whether it asks for them in time shows when they end.
 */
export const fileLookups = (eachStep: typeof atEachStep, bad: string[]): string[] =>
  races.flatMap((race) => Object.values(Then).map((then) => tryRace(eachStep, race, then, bad)))
