/** What each word of the shared tables is called: its table, the row and the field. */
import {
  APP_BASE,
  AskField,
  BLOCK_BASE,
  COMMAND_BASE,
  COMMAND_WORDS,
  DentryField,
  DentryFlag,
  F,
  FILE_BASE,
  G,
  HandleField,
  Head,
  I as Pipe,
  InodeField,
  INOTIFY_BASE,
  KernelRows,
  type Layout,
  LineWord,
  LoadField,
  M,
  MAX_FILES,
  MAX_MEMORIES,
  MAX_TERMINALS,
  MAX_WORKERS,
  MEMORY_BASE,
  ModuleRows,
  MountField,
  mountRow,
  MOST_PROCS,
  NETWORK_BASE,
  P,
  PAGE_WORDS,
  PageField,
  PIPE_BASE,
  PROC_BASE,
  QUEUE_BASE,
  SOCKET_BASE,
  T,
  TERMINAL_BASE,
  TerminalRow,
  W,
  WORKER_BASE,
} from "../../core.ts"
import {
  differentWords,
  freeNames,
  freePages,
  type Tables,
  unusedPages,
} from "../../compared-tables.ts"

type Numbers = Readonly<Record<string, number | string>>
/** A table, or a stretch of words that all mean the same. */
interface Table {
  readonly name: string
  readonly first: number
  readonly words: number
  readonly count: number
  readonly fields: readonly Field[]
  /** The field that is 0 in a row that nobody has. */
  readonly state?: number
  /** What a row is called when most of its words mean nothing any more. */
  readonly nameIn?: (words: Int32Array, row: number) => string | undefined
  /** Where such rows begin, in a table that has no field for it. */
  readonly free?: (live: Tables) => ReadonlySet<number>
}
interface Field {
  readonly name: string
  readonly at: number
}
export type Part = "kernel" | "store"
/** `place` is counted from the first word of the field. */
export interface Named {
  readonly table: string
  readonly row: number
  readonly field: string
  readonly place: number
  readonly isFree: boolean
}

/** Of an enum of field numbers. When two names have one number, the first one counts. */
function fieldsIn(fields: Numbers, from = 0): Field[] {
  const found = new Map<number, string>()
  for (const [name, at] of Object.entries(fields))
    if (typeof at === "number" && name !== "WORDS" && !found.has(at + from))
      found.set(at + from, name)
  return Array.from(found, ([at, name]) => ({ name, at })).toSorted((a, b) => a.at - b.at)
}
const oneField = (name: string): readonly Field[] => [{ name, at: 0 }]
const endOf = ({ first, words, count }: Table): number => first + words * count

const { KNOWN_BASE, KNOWN_WORDS, Knows, PROGRAM_WORDS } = KernelRows
/** As `late/commands.ts` has them. */
export const Command = {
  SEQ: 0,
  STARTED: 2,
  NAME: 4,
  PATH_BYTES: 8,
  ARGUMENT_BYTES: 9,
  TEXT: 10,
} as const
const knowledge = fieldsIn(Knows as Numbers)
  .filter(({ name }) => name !== "KINDS")
  .map(({ name, at }) => ({ name, at: at * PROGRAM_WORDS }))
/** The words of a terminal: those of the kernel, of its lines, and of the module that looks after it. */
const terminalFields = fieldsIn(T as Numbers)
  .filter(({ name }) => name !== "Rules")
  .concat(
    fieldsIn(LineWord as Numbers, T.Rules).filter(({ name }) => name !== "STATE_WORDS"),
    fieldsIn(TerminalRow as Numbers).filter(({ name }) => name !== "END"),
  )
  .toSorted((a, b) => a.at - b.at)

const FEATURES = [
  ["eventfd", ModuleRows.EVENT_BASE, ModuleRows.Event, ModuleRows.MAX_EVENTS],
  ["timerfd", ModuleRows.TIMER_BASE, ModuleRows.Timer, ModuleRows.MAX_TIMERS],
  ["signalfd", ModuleRows.SIGNAL_BASE, ModuleRows.SignalFile, ModuleRows.MAX_SIGNAL_FILES],
  ["epoll", ModuleRows.EPOLL_BASE, ModuleRows.Epoll, ModuleRows.MAX_EPOLLS],
  ["watch", ModuleRows.WATCH_BASE, ModuleRows.Watch, ModuleRows.MAX_WATCHES],
  ["socket", SOCKET_BASE, ModuleRows.Socket, ModuleRows.MAX_SOCKETS],
  ["lock", ModuleRows.LOCK_BASE, ModuleRows.Lock, ModuleRows.MAX_LOCKS],
  ["wait for a lock", ModuleRows.LOCK_WAIT_BASE, ModuleRows.LockWait, MOST_PROCS],
  ["FIFO", ModuleRows.FIFO_BASE, ModuleRows.Fifo, ModuleRows.MAX_FIFOS],
  ["inotify", INOTIFY_BASE, ModuleRows.Inotify, ModuleRows.MAX_INOTIFY],
  ["app", APP_BASE, ModuleRows.App, ModuleRows.MAX_APPS],
  [
    "process file",
    ModuleRows.PROCESS_FILE_BASE,
    ModuleRows.ProcessFile,
    ModuleRows.MAX_PROCESS_FILES,
  ],
] as const
const LOCK_LISTS = ModuleRows.LOCK_WAIT_BASE + MOST_PROCS * ModuleRows.LockWait.WORDS
/** One behind the other. Words that no table has are room for more. */
const KERNEL: readonly Table[] = [
  { name: "system", first: 0, words: G.WORDS, count: 1, fields: fieldsIn(G) },
  {
    name: "file",
    first: FILE_BASE,
    words: F.WORDS,
    count: MAX_FILES,
    fields: fieldsIn(F),
    state: F.Kind,
  },
  {
    name: "pipe",
    first: PIPE_BASE,
    words: Pipe.WORDS,
    count: KernelRows.MOST_PIPES,
    fields: fieldsIn(Pipe),
    state: Pipe.State,
  },
  { name: "worker", first: WORKER_BASE, words: W.WORDS, count: MAX_WORKERS, fields: fieldsIn(W) },
  {
    name: "block",
    first: BLOCK_BASE,
    words: 1,
    count: KernelRows.MOST_BLOCKS,
    fields: oneField("Owner"),
  },
  {
    name: "terminal",
    first: TERMINAL_BASE,
    words: T.WORDS,
    count: MAX_TERMINALS,
    fields: terminalFields,
    state: T.State,
  },
  { name: "memory", first: MEMORY_BASE, words: M.WORDS, count: MAX_MEMORIES, fields: fieldsIn(M) },
  { name: "queue", first: QUEUE_BASE, words: 1, count: MOST_PROCS, fields: oneField("Sent") },
  {
    name: "what a Worker knows",
    first: KNOWN_BASE,
    words: KNOWN_WORDS,
    count: MAX_WORKERS,
    fields: knowledge,
  },
  {
    name: "command",
    first: COMMAND_BASE,
    words: COMMAND_WORDS,
    count: MOST_PROCS,
    fields: fieldsIn(Command),
  },
  ...FEATURES.map(([name, first, fields, count]) => ({
    name,
    first,
    words: fields.WORDS,
    count,
    fields: fieldsIn(fields as Numbers),
    state: 0,
  })),
  {
    name: "waits for locks",
    first: LOCK_LISTS,
    words: ModuleRows.FIFO_BASE - LOCK_LISTS,
    count: 1,
    fields: oneField("Who"),
  },
  {
    name: "watching",
    first: ModuleRows.WATCHING_BASE,
    words: ModuleRows.Watching.WORDS,
    count: 1,
    fields: fieldsIn(ModuleRows.Watching),
  },
  {
    name: "watches by file",
    first: ModuleRows.WATCH_LIST_BASE,
    words: 1,
    count: ModuleRows.WATCH_LISTS,
    fields: oneField("First"),
  },
  {
    name: "network",
    first: NETWORK_BASE,
    words: ModuleRows.Network.WORDS,
    count: 1,
    fields: fieldsIn(ModuleRows.Network),
  },
  {
    name: "process files",
    first: ModuleRows.PROCESS_FILES_OPEN,
    words: 1,
    count: 1,
    fields: oneField("Open"),
  },
  {
    name: "process",
    first: PROC_BASE,
    words: P.WORDS,
    count: MOST_PROCS,
    fields: fieldsIn(P),
    state: P.State,
  },
]
/** The tables that stand in the head of the store. */
const HEAD = fieldsIn(Head).filter(({ at }) => at < Head.LOADS)
const storeTables = (at: Layout): readonly Table[] => [
  {
    name: "volume",
    first: mountRow(0),
    words: MountField.WORDS,
    count: (Head.HELD - Head.MOUNTS) / MountField.WORDS,
    fields: fieldsIn(MountField),
  },
  { name: "store", first: 0, words: Head.LOADS, count: 1, fields: HEAD },
  {
    name: "question to the disk",
    first: Head.LOADS,
    words: LoadField.WORDS,
    count: (at.undo - Head.LOADS) / LoadField.WORDS,
    fields: fieldsIn(LoadField).concat([
      { name: "ASKS_PAGE", at: AskField.STATE },
      { name: "ASKS_PAGE_FOR", at: AskField.WHAT },
      { name: "ASKS_PAGE_NAME", at: AskField.NAME },
    ]),
  },
  { name: "undo", first: at.undo, words: at.buckets - at.undo, count: 1, fields: oneField("Note") },
  {
    name: "bucket",
    first: at.buckets,
    words: 1,
    count: at.bucketMask + 1,
    fields: oneField("First"),
  },
  {
    name: "inode",
    first: at.inode,
    words: InodeField.WORDS,
    count: at.inodes,
    fields: fieldsIn(InodeField),
    state: InodeField.MODE,
  },
  {
    name: "name",
    first: at.dentry,
    words: DentryField.WORDS,
    count: at.dentries,
    fields: fieldsIn(DentryField),
    free: freeNames,
    nameIn: (store, row) =>
      (store[row + DentryField.LENGTH]! & DentryFlag.GONE) === 0 ? undefined : "removed name",
  },
  {
    name: "handle",
    first: at.handle,
    words: HandleField.WORDS,
    count: at.handles,
    fields: fieldsIn(HandleField),
    state: HandleField.INODE,
  },
  {
    name: "rows that stay",
    first: at.stays,
    words: at.pageTable - at.stays,
    count: 1,
    fields: oneField("Bits"),
  },
  {
    name: "page",
    first: at.pageTable,
    words: PageField.WORDS,
    count: at.pages,
    fields: fieldsIn(PageField),
    free: freePages,
  },
  {
    name: "bytes of page",
    first: at.page,
    words: PAGE_WORDS,
    count: at.pages,
    fields: oneField("Bytes"),
    free: unusedPages,
  },
]

/** Says of each word what it is. */
export class Fields {
  private readonly tables: Readonly<Record<Part, readonly Table[]>>
  private readonly free = new Map<Table, ReadonlySet<number>>()
  constructor(private readonly live: Tables) {
    this.tables = { kernel: KERNEL, store: storeTables(live.at) }
  }
  at(part: Part, word: number): Named {
    const table = this.tables[part].find((one) => word >= one.first && word < endOf(one))
    if (!table) return { table: part, row: 0, field: "room for more", place: word, isFree: true }
    const row = Math.floor((word - table.first) / table.words)
    const from = table.first + row * table.words
    const field = table.fields.findLast(({ at }) => at <= word - from)
    return {
      table: table.nameIn?.(this.live[part], from) ?? table.name,
      row,
      field: field?.name ?? "room for more",
      place: word - from - (field?.at ?? 0),
      isFree: this.isFree(part, table, from),
    }
  }
  private isFree(part: Part, table: Table, row: number): boolean {
    if (table.state !== undefined) return this.live[part][row + table.state] === 0
    if (!table.free) return false
    const known = this.free.get(table) ?? table.free(this.live)
    this.free.set(table, known)
    return known.has(row)
  }
}

/** What differs between two states that look the same, for somebody who then looks at the tables. */
export function onlyInTables(before: Tables, after: Tables): string[] {
  const fields = new Fields(before)
  return differentWords(before, after, true).map(({ of, word, one, two, text }) => {
    if (of === "watches") return text
    const { table, row, field, place } = fields.at(of, word)
    const name = `${table} ${row} ${field}${place === 0 ? "" : ` ${place}`}`
    return `${name} ${one} → ${two}`
  })
}
