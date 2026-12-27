/** On which lists the sleeping threads are, for the report of a hang. */
import type { System } from "../../kernel/page/system.ts"
import {
  Access,
  G,
  I as Pipe,
  type Kernel,
  KernelRows,
  Kind,
  ModuleRows,
  TerminalRow,
} from "./core.ts"

const { Epoll, Event, Fifo, Inotify, LockWait, ProcessFile, SignalFile, Socket, Timer } = ModuleRows
const { F, FILE_ACCESS, FILE_BASE, LIST_WORDS, MAX_FILES, MAX_TERMINALS, MOST_PROCS } = KernelRows
const { PIPE_BASE, T, TERMINAL_BASE } = KernelRows
type Tables = Pick<Kernel, "words" | "at">
interface Table {
  readonly name: string
  readonly from: number
  readonly words: number
  readonly count: number
  /** Where the lists are in a row, by what those on it wait for. */
  readonly lists: Readonly<Record<string, number>>
  /** Other numbers of the row that say why nobody wakes them. */
  readonly shows?: Readonly<Record<string, number>>
}
/** The first word of each row is 0 while nobody has it. */
const tablesOf = ({ at }: Tables): readonly Table[] => [
  {
    name: "pipe",
    from: PIPE_BASE,
    words: Pipe.WORDS,
    count: at.pipes,
    lists: { bytes: Pipe.ReadWait, room: Pipe.WriteWait },
    shows: { readers: Pipe.Readers, writers: Pipe.Writers, head: Pipe.Head, tail: Pipe.Tail },
  },
  {
    name: "FIFO",
    from: ModuleRows.FIFO_BASE,
    words: Fifo.WORDS,
    count: ModuleRows.MAX_FIFOS,
    lists: { "a reader": Fifo.WantReader, "a writer": Fifo.WantWriter },
    shows: { pipe: Fifo.Pipe, "opened to read": Fifo.ReaderOpens, "to write": Fifo.WriterOpens },
  },
  {
    name: "socket",
    from: ModuleRows.SOCKET_BASE,
    words: Socket.WORDS,
    count: ModuleRows.MAX_SOCKETS,
    lists: { "a connection": Socket.Wait },
    shows: { state: Socket.State, queued: Socket.Queued },
  },
  {
    name: "terminal",
    from: TERMINAL_BASE,
    words: T.WORDS,
    count: MAX_TERMINALS,
    lists: {
      input: TerminalRow.ReadWait,
      room: TerminalRow.RoomWait,
      output: TerminalRow.MasterWait,
    },
  },
  {
    name: "eventfd",
    from: ModuleRows.EVENT_BASE,
    words: Event.WORDS,
    count: ModuleRows.MAX_EVENTS,
    lists: { "a number": Event.ReadWait, room: Event.WriteWait },
  },
  {
    name: "timerfd",
    from: ModuleRows.TIMER_BASE,
    words: Timer.WORDS,
    count: ModuleRows.MAX_TIMERS,
    lists: { "its moment": Timer.Wait },
  },
  {
    name: "signalfd",
    from: ModuleRows.SIGNAL_BASE,
    words: SignalFile.WORDS,
    count: ModuleRows.MAX_SIGNAL_FILES,
    lists: { "a signal": SignalFile.Wait },
  },
  {
    name: "epoll",
    from: ModuleRows.EPOLL_BASE,
    words: Epoll.WORDS,
    count: ModuleRows.MAX_EPOLLS,
    lists: { "an event": Epoll.Wait },
  },
  {
    name: "inotify",
    from: ModuleRows.INOTIFY_BASE,
    words: Inotify.WORDS,
    count: ModuleRows.MAX_INOTIFY,
    lists: { "a change": Inotify.Wait },
  },
  {
    name: "file of a process",
    from: ModuleRows.PROCESS_FILE_BASE,
    words: ProcessFile.WORDS,
    count: ModuleRows.MAX_PROCESS_FILES,
    lists: { "its end": ProcessFile.Wait },
  },
]
/** The slots on the list that begins at this word. */
function slotsOn({ words, at }: Tables, list: number): readonly number[] {
  const slots: number[] = []
  for (let slot = 0; slot < at.processes; slot++)
    if (Atomics.load(words, list + (slot >>> 5)) & (1 << (slot & 31))) slots.push(slot)
  return slots
}
/**
 * Whether anybody has had the other end of a FIFO open since `row` was opened, a file on it, or had it then. Its row counts how often
 * that end was opened, and the file keeps the number up to which nobody has come. Whoever still waits when they differ was not told,
 * which is a fault of the kernel. If they are the same, it is right to wait.
 */
function meetingAt(words: Int32Array, row: number): string {
  const fifo = ModuleRows.FIFO_BASE + words[row + F.Target]! * Fifo.WORDS
  const reads = words[row + F.Flags]! >> FILE_ACCESS === Access.Read
  const [before, now] = [
    words[row + F.Own],
    words[fifo + (reads ? Fifo.WriterOpens : Fifo.ReaderOpens)],
  ]
  return `${before === now ? "nobody" : "somebody"} has had the other end open, its count was ${before} and is ${now}`
}
/** The row of an inode is not the number that programs see. */
function endsOfFifos({ words }: Tables): readonly string[] {
  const lines: string[] = []
  for (let file = 0; file < MAX_FILES; file++) {
    const row = FILE_BASE + file * F.WORDS
    if (words[row + F.Kind] !== Kind.FIFO) continue
    const access = Access[words[row + F.Flags]! >> FILE_ACCESS] ?? "Both"
    const fifo = words[row + F.Target]!
    const inode = words[ModuleRows.FIFO_BASE + fifo * Fifo.WORDS + Fifo.Inode]
    lines.push(`FIFO ${fifo} of inode row ${inode} is open, ${access}: ${meetingAt(words, row)}`)
  }
  return lines
}
/**
 * A line for each list with somebody on it, by their slots. Whoever is on none waits for a child, a signal or a moment, or runs. One
 * whom something else has woken may still be on the list from before.
 */
export function whoWaits(tables: Tables): readonly string[] {
  const { words } = tables
  const lines: string[] = []
  const look = (what: string, list: number): void => {
    const slots = slotsOn(tables, list)
    if (slots.length > 0) lines.push(`${slots.join(", ")} on the list for ${what}`)
  }
  look("the disk", G.DiskWait)
  const locks = ModuleRows.LOCK_WAIT_BASE + MOST_PROCS * LockWait.WORDS
  for (let i = 0; i < ModuleRows.LOCK_LISTS; i++) look("locks of files", locks + i * LIST_WORDS)
  for (const { name, from, words: size, count, lists, shows = {} } of tablesOf(tables))
    for (let i = 0; i < count; i++) {
      const row = from + i * size
      if (Atomics.load(words, row) === 0) continue
      const seen = Object.entries(shows).map(([word, at]) => `${word} ${words[row + at]}`)
      const which = [`${name} ${i}`].concat(seen).join(", ")
      for (const [what, at] of Object.entries(lists)) look(`${what}: ${which}`, row + at)
    }
  return lines.concat(endsOfFifos(tables))
}
/** All that the page can say about who does what, and who sleeps where. */
export const whereabouts = (system: Pick<System, "kernel" | "whereabouts">): string =>
  [system.whereabouts()].concat(whoWaits(system.kernel)).join("\n")
