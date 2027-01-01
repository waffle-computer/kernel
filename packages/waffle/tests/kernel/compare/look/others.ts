/** The system as a whole, its pipes and locks, and what programs wait for like files. */
import {
  G,
  I as Pipe,
  NONE,
  PIPE_BASE,
  SMALL_PIPE_BYTES,
} from "../../../../kernel/tables/layout.ts"
import { LockKind, LockMode, NO_END } from "../../../../kernel/tables/file-locks.ts"
import { ModuleRows } from "../../core.ts"
import { SocketState } from "../../../../kernel/tables/sockets.ts"
import { blockAt, heldIn, type Lists, type Part, type Seen, waiting } from "./seen.ts"
import { ending, type Fields, fieldsOf, isSaid, mask, named, rowOf, type Tell } from "./words.ts"

const { App, Epoll, Event, Fifo, Lock, ProcessFile, SignalFile, Socket, Timer, Watch } = ModuleRows

const SYSTEM = fieldsOf(
  G,
  {
    OverStatus: (status) => (status === 0 ? undefined : ending(status)),
  },
  [
    "FileHint",
    "PipeHint",
    "Began",
    // Told by its name.
    "First",
    "Demand",
    "LocksRecovered",
    "UpdatesUndone",
    "WordsUndone",
    "OverWake",
    "ScreenWake",
    "ProcHigh",
    "Marks",
    "Idle",
    "Told",
    "DiskWait",
    "LoadAt",
    "LoadRan",
    "LoadOne",
    "LoadFive",
    "LoadFifteen",
  ],
)
export const system: Part = (seen, all) => {
  const said = rowOf(seen.words, 0, SYSTEM)
  const first = seen.words[G.First]! - 1
  if (first !== NONE) said["process number 1"] = seen.processes.nameAt(first)
  const lastChange = seen.files.lastChange()
  if (lastChange) said["last change"] = lastChange
  waiting(seen, 0, [["for the disk", G.DiskWait]], said)
  all.set("the system", said)
}

/** Rows of what programs wait for like files. The first word of each is 0 when it is free. */
interface Table {
  readonly name: string
  readonly first: number
  readonly words: number
  readonly count: number
  readonly fields: Fields
  readonly lists: Lists
}
const time: Tell = (value) => (value === 0 ? undefined : "set")
const TABLES: readonly Table[] = [
  {
    name: "eventfd",
    first: ModuleRows.EVENT_BASE,
    words: Event.WORDS,
    count: ModuleRows.MAX_EVENTS,
    fields: fieldsOf(Event, { Semaphore: isSaid }, ["State", "ReadWait", "WriteWait"]),
    lists: [
      ["to read", Event.ReadWait],
      ["to write", Event.WriteWait],
    ],
  },
  {
    name: "timerfd",
    first: ModuleRows.TIMER_BASE,
    words: Timer.WORDS,
    count: ModuleRows.MAX_TIMERS,
    fields: fieldsOf(Timer, { Due: time, Period: time }, ["State", "Wait"]),
    lists: [["for it", Timer.Wait]],
  },
  {
    name: "signalfd",
    first: ModuleRows.SIGNAL_BASE,
    words: SignalFile.WORDS,
    count: ModuleRows.MAX_SIGNAL_FILES,
    fields: fieldsOf(SignalFile, { Mask: mask }, ["State", "Wait"]),
    lists: [["for it", SignalFile.Wait]],
  },
  {
    name: "epoll",
    first: ModuleRows.EPOLL_BASE,
    words: Epoll.WORDS,
    count: ModuleRows.MAX_EPOLLS,
    fields: fieldsOf(Epoll, {}, ["State", "FirstReady", "LastReady", "Wait"]),
    lists: [["for it", Epoll.Wait]],
  },
  {
    name: "watch",
    first: ModuleRows.WATCH_BASE,
    words: Watch.WORDS,
    count: ModuleRows.MAX_WATCHES,
    fields: fieldsOf(Watch, { IsReady: isSaid }, ["File", "NextReady", "PreviousReady", "Links"]),
    lists: [],
  },
  {
    name: "process file",
    first: ModuleRows.PROCESS_FILE_BASE,
    words: ProcessFile.WORDS,
    count: ModuleRows.MAX_PROCESS_FILES,
    fields: fieldsOf(ProcessFile, { Life: named(ModuleRows.Life) }, ["Wait"]),
    lists: [["for it", ProcessFile.Wait]],
  },
  {
    name: "socket",
    first: ModuleRows.SOCKET_BASE,
    words: Socket.WORDS,
    count: ModuleRows.MAX_SOCKETS,
    fields: fieldsOf(Socket, { State: named(SocketState) }, ["Wait", "Name", "Next"]),
    lists: [["for it", Socket.Wait]],
  },
  {
    name: "command",
    first: ModuleRows.APP_BASE,
    words: App.WORDS,
    count: ModuleRows.MAX_APPS,
    fields: fieldsOf(App, { Begins: isSaid }, []),
    lists: [],
  },
]
export const tables: Part = (seen, all) => {
  for (const { name, first, words, count, fields, lists } of TABLES)
    for (let i = 0; i < count; i++) {
      const row = first + i * words
      if (seen.words[row] === 0) continue
      const said = rowOf(seen.words, row, fields)
      waiting(seen, row, lists, said)
      all.set(`${name} ${i}`, said)
    }
}

const PIPE_LISTS: Lists = [
  ["to read", Pipe.ReadWait],
  ["to write", Pipe.WriteWait],
]
function pipeAt(seen: Seen, pipe: number): number {
  const block = seen.words[PIPE_BASE + pipe * Pipe.WORDS + Pipe.Block]!
  return block === NONE ? seen.at.ringBytes + pipe * SMALL_PIPE_BYTES : blockAt(seen, block)
}
export const pipes: Part = (seen, all) => {
  const { words, at } = seen
  for (let pipe = 0; pipe < at.pipes; pipe++) {
    const row = PIPE_BASE + pipe * Pipe.WORDS
    if (words[row + Pipe.State] === 0) continue
    const [readers, writers, size, need] = [Pipe.Readers, Pipe.Writers, Pipe.Bytes, Pipe.Need].map(
      (field) => words[row + field]!,
    ) as [number, number, number, number]
    const ring = { from: pipeAt(seen, pipe), size, tail: row + Pipe.Tail, head: row + Pipe.Head }
    const said: Record<string, string> = {
      readers: String(readers),
      writers: String(writers),
      holds: heldIn(seen, ring) ?? "nothing",
      room: String(size),
    }
    if (need !== 0) said["a writer needs"] = String(need)
    waiting(seen, row, PIPE_LISTS, said)
    all.set(`pipe ${pipe}`, said)
  }
}

const TWO_WORDS = 2 ** 32
/** Below 0 is what isn't in the store. `LockPlace` in `ground/src/tables/locks.rs` makes that of a kind and of a number that it has there. */
const KIND_SHIFT = 24
const elsewhere = (place: number): string =>
  `number ${~place & ((1 << KIND_SHIFT) - 1)} of kind ${~place >> KIND_SHIFT}`
export const locks: Part = ({ words, files, processes }, all) => {
  const long = (at: number): number => (words[at]! >>> 0) + (words[at + 1]! >>> 0) * TWO_WORDS
  for (let i = 0; i < ModuleRows.MAX_LOCKS; i++) {
    const row = ModuleRows.LOCK_BASE + i * Lock.WORDS
    const [kind, owner, inode, mode] = [Lock.Kind, Lock.Owner, Lock.Inode, Lock.Mode].map(
      (field) => words[row + field]!,
    ) as [number, number, number, number]
    if (kind === 0) continue
    const by =
      kind === LockKind.PROCESS
        ? `process ${owner}`
        : `an open file, ${processes.descriptorOf(owner)},`
    const end = long(row + Lock.End)
    const range = `from ${long(row + Lock.Start)} to ${end === NO_END ? "its end" : end}`
    const inStore = files.pathOf(inode) ?? "a file without a name"
    const file = inode < 0 ? elsewhere(inode) : inStore
    all.set(`lock of ${by} on ${file} ${range}`, { [LockMode[mode]!.toLowerCase()]: "" })
  }
}
export const lockWaits: Part = ({ words, at, processes }, all) => {
  const { LockWait, LOCK_WAIT_BASE } = ModuleRows
  for (let slot = 0; slot < at.processes; slot++) {
    const row = LOCK_WAIT_BASE + slot * LockWait.WORDS
    const [pid, blocker] = [words[row + LockWait.Pid]!, words[row + LockWait.Blocker]!]
    if (pid !== 0) all.set(`${processes.nameAt(slot)} at a lock`, { "waits for": String(blocker) })
  }
}

const FIFO = fieldsOf(Fifo, {}, ["Inode", "ReaderOpens", "WriterOpens", "WantReader", "WantWriter"])
const FIFO_LISTS: Lists = [
  ["for a reader", Fifo.WantReader],
  ["for a writer", Fifo.WantWriter],
]
export const fifos: Part = (seen, all) => {
  for (let i = 0; i < ModuleRows.MAX_FIFOS; i++) {
    const row = ModuleRows.FIFO_BASE + i * Fifo.WORDS
    const inode = seen.words[row + Fifo.Inode]!
    if (inode === 0) continue
    const said = rowOf(seen.words, row, FIFO)
    waiting(seen, row, FIFO_LISTS, said)
    all.set(`the open FIFO ${seen.files.pathOf(inode) ?? "without a name"}`, said)
  }
}
