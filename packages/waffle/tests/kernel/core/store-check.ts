/**
 * Whether the module changes the tables only while its Worker has the lock, and only what it has written down before. The build
 * for tests pauses before each store, copy and fill, and says there which line of the source it is. A test calls `checkStores`
 * before it makes a world, and asks for `strayStores` at its end. `saveReached` says which lines it came to, so that `listed.ts`
 * can name those that no test has come to.
 */
import {
  MAX_MEMORY_MAPS,
  MEMORY_MAP_BASE,
  MemoryMap,
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import {
  F,
  FILE_BASE,
  G,
  I as Pipe,
  MAX_FILES,
  MAX_TERMINALS,
  MOST_PIPES,
  MOST_PROCS,
  P,
  PIPE_BASE,
  PROC_BASE,
  T,
  TERMINAL_BASE,
  PAGE_OWNER,
  WORD_BYTES,
} from "../../../kernel/tables/layout.ts"
import * as rows from "../../../kernel/tables/rows.ts"
import { InodeField, LOCK_NUMBER, UNDO_PAIRS, Head } from "../../../kernel/tables/store.ts"
import { addressesOf, roomOf, type Tables } from "../../../kernel/core/tables.ts"
import { PartState } from "../../../kernel/shared-memory/calls.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { AREA, ROOM } from "../../../kernel/core/area.ts"
import { GroupRow, GroupsHead } from "../../../kernel/core/memory-groups.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { Core } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type InWorker, watch } from "./version.ts"

/** Where the module changes something. */
export interface Site {
  /** Its name in the module, which has other functions in it. */
  readonly function: string
  readonly kind: "load" | "store" | "atomic" | "bulk"
  readonly op: string
  /** The file and the line that ask for it. */
  readonly line: string
  /** The functions of the source around it, the innermost first. */
  readonly within: readonly string[]
}
type Reasons = Readonly<Record<string, string>>
const LIMIT_MEMORIES = "memories::limit_memories"
const ATOMIC_STORE = "I32AtomicStore"
/** Functions of the source that change something without the lock, each with its file. */
const WITHOUT_LOCK: Reasons = {
  "masks::change_mask": "the mask of the calling thread, which only it changes",
  "reads::step_alone": "the position in a file that no other process has",
  "positions::move_position": "the same",
  "reads::mark_used": "a hint for the disk Worker",
  "saves::ask_for_save": "words that only tell the disk Worker that somebody asks",
  "loads::ask_and_wait": "the word on which the disk Worker sleeps",
  "loads::file_over": "the question for the disk Worker, which is the thread's own",
  "asks::ask": "the same, before it waits for the page",
  "asks::answer": "the page's answer to a question that is still the same",
  "needs::ask": "the same, and the word on which the disk Worker sleeps",
  "disk::kept::pages_unneeded":
    "the same, and that word, before the thread or its next try waits for a save",
  "needs::outcome_of": "the question for the disk Worker, once it is answered",
  "long_writes::move_left": "pages that no file has yet, and that only this Worker uses",
  "memories::count_memory": "only the Worker itself counts what its programs have",
  "memories::count_memories": "the same",
  "memories::set_memory_pages":
    "only the program that has the memory says how much of it is its own",
  "memories::grow_memory": "the same, and it looks again when another thread was faster",
  "clock::tell": "the latest moment that anybody was told, which only grows, each time in one step",
  "memories::starve": "it only counts how often somebody has asked",
  "workers::be_ready": "a Worker that begins, which nobody has given anything yet",
  "workers::set_idle": "a hint, and the swap leaves a Worker alone that was told to stop",
  "workers::set_load": "what a Worker says about itself, for whoever looks for one",
  "workers::set_active": "the same",
  "workers::set_spare": "the same",
  "workers::set_running": "only the Worker of a thread says whether it runs",
  "workers::ran": "what a Worker says about itself, and about the thread that runs there",
  "long_times::count_time": "the time of a thread, which only its own Worker counts",
  "workers::falls_asleep": "only the Worker of a thread says whether it sleeps",
  "workers::wakes_up": "the same",
  "workers::take_woken": "marks that others set, and only the Worker itself takes away",
  "workers::demand_worker": "a word on which the page sleeps",
  "workers::set_room": "only the page changes it",
  "workers::allow": "the same",
  "lock::take": "the lock itself",
  "lock::release": "the lock itself, and what wakes others",
  "lock::release_for": "the lock itself",
  "lock::take_over": "the lock itself",
  "lock::wake_all": "words that only wake others",
  "lock::tell_closed":
    "a closed row that only the Worker writes that tells the host of it, until it is free",
  "lock::wake_beside": "the same",
  "lock::wake_watchers": "the same",
  "lock::wake_everybody": "the same",
  "edit::wake_disk": "the word on which the disk Worker sleeps",
  "terminals::page::type_keys": "only the page types on a terminal that it holds",
  "terminals::page::look_at_terminal":
    "only the page looks at it, and a swap leaves alone what a program has thrown away",
  "terminals::page::ask_size": "what the page asks for, which only whoever has the lock takes away",
  "terminals::page::ask_end": "the same, and it stays",
  "tables::terminals::note_without_lock":
    "whoever has the lock next looks at a terminal once more than it must",
}
/** Functions of `ground` that work on the list itself, or on words that no undo may put back. */
const NOT_WRITTEN_DOWN: Reasons = {
  "lib::broken": "the first place where the tables are broken, which no undo may take back",
  "undo::undo": "puts back what the list says",
  "undo::settle": "the same for somebody who is gone",
  "undo::undo_with_readers": "the same",
  "lock::abandon": "the word that says who is at work under the lock",
  "lock::take_over": "nobody is at work any more, whether or not the rest is put back",
  "lock::retire": "a Worker that was told to stop is never told to go on",
  "lock::admit": "a number that is counted once too often does no harm",
  "edit::let_readers_in": "sequence words, once the change is done",
  "edit::wake_disk": "the word on which the disk Worker sleeps, once the change is done",
  "edit::count_change": "one change too many for the disk does no harm",
  "disk::kept::give_up_answer": "a page that leaves memory too early only has to come once more",
  "disk::kept::wake_for_room":
    "the word on which the disk Worker sleeps, which looks once too often",
  "tables::terminals::note": "whoever has the lock next looks at a terminal once more than it must",
  "tables::terminals::noted":
    "whoever takes the lock from somebody who is gone looks at every terminal",
  "tables::terminals::show": "the page draws once more than it must",
  "tables::terminals::save": "what can be seen and typed over, once the change is done",
  "terminals::notes::serve": "the size that the page has asked for, once the terminal has it",
  "terminals::line::drop_output":
    "the page may look at the output at any time, and what it has seen is gone",
}
/** What goes through these is always written down. */
const WRITTEN = /^(lock::set|undo::put)$/
/** These take only a field of a row that is free, or a hint, or store once more what is there. The compiler sees to that. */
const NEEDS_NO_NOTE = /^((lock|undo|change)::fill|lock::fill_from|free::clear|lock::confirm)$/
/** This one stores what is there already, so an undo has nothing to bring back. */
const CONFIRMS = "lock::confirm"
/** Whoever stores in another way under the lock says here why no undo has to put that back. */
const FILLS: Reasons = {
  "processes::be_born": "what `/proc` tells about a process that has not begun",
  "processes::begin_thread": "the same about a thread",
  "processes::take_name": "the same",
  "exec::name_program":
    "the same about a program, and a sequence word is odd until all of it is there",
  "reads::mark_used": "a hint for the disk Worker",
  "loads::put_question": "the question for the disk Worker, which is the thread's own",
  "disk::unsaved::listen_for_change":
    "whether the disk Worker sleeps, which it says itself, and whoever takes its lock wakes it",
  "pages::take_page": "a hint for the disk Worker, on a page that no file names yet",
  "disk::cache::let_go": "the same hint",
  "disk::cache::pages_arrived": "the same",
  "disk::aside::aside_arrived": "the same",
  "inodes::take": "a time that nobody may get again, even if the change is undone",
  "held_pages::add": "the row of a page that no file has",
  "held_pages::take_again": "which file had a page that no file has now",
  "held_pages::give_to": "the place in a file of a page that no file names yet",
}
/** The same for bytes. The words that these change are written down. */
const FILLS_BYTES: Reasons = {
  "disk::answers::lay_out":
    "a page that answers no question until it says which one, and that comes after this",
  "entries::put_words": "a part of a name that is free until its last word",
  "notices::last_names::first_block": "a block that is nobody's until the tables name it",
  "notices::last_names::keep":
    "a name of a file that still has one when this is undone, and then nobody asks for it",
  "notices::records::make_room":
    "the head of a block, at which nobody looks while it is the last one",
  "notices::records::note": "room in a block that its row does not count yet",
  "notices::records::put_head": "the same",
  "notices::telling::each_piece": "the same",
  "notices::telling::put_path": "the same",
  "pipes::grow": "a block that is nobody's until the row names it",
  "proc::reads::keep_text": "the same",
  "pipes::put_in": "room in a pipe that its row does not count yet",
  "terminals::screen::push": "room in the output of a terminal that nobody can see yet",
  "terminals::screen::print": "the same",
  "terminals::line::append": "room behind the line that is being typed",
  "terminals::line::finish_line": "where a line ends that nobody knows of yet",
  "terminals::master::write": "room for typed bytes that the row does not count yet",
  "pages::made_within": "a page that no file names yet",
  "pages::replace_page": "the same",
  "making::fill": "the same",
  "disk::cache::put_map": "the same",
  "disk::away::expect_away": "a page that no directory names yet",
  "writes::copy_in":
    "a page that no file named before, or the only one of a write, which may be cut short",
  "writes::clear_past_end": "bytes past the end of a file, which mean nothing",
  "sockets::datagrams::put_down": "the same",
  "sockets::datagrams::put_word": "the same",
  "sockets::names::set_name": "the name of a socket that has none until its length says so",
  "long_writes::move_left": "pages that no file has yet",
  "long_writes::keep_old": "the same",
}
const OF_GROUND = /^(word|bytes|free|rows|undo|change|edit|lock|tables::\w+)::/
/** The function that asks for a store, and not the one of `ground` that makes it. */
export const ownerOf = ({ within }: Site): string =>
  within.find((name) => !OF_GROUND.test(name)) ?? ""
const isIn = (reasons: Reasons, { within }: Site): boolean => within.some((name) => name in reasons)
function isFill(site: Site): boolean {
  if (site.within.some((name) => WRITTEN.test(name))) return false
  if (site.within.some((name) => NEEDS_NO_NOTE.test(name))) return true
  const owner = ownerOf(site)
  return owner in FILLS || (owner in FILLS_BYTES && site.within[0]!.startsWith("bytes::"))
}

/** A table whose rows say themselves whether they are free: 0 in the word `state` does. */
interface Rows {
  readonly first: number
  readonly words: number
  readonly count: number
  readonly state: number
}
/** The tables for `Fresh::of`. Whoever gives a new one `HasState` adds it here. */
const ROWS: readonly Rows[] = [
  { first: MEMORY_MAP_BASE, words: MemoryMap.WORDS, count: MAX_MEMORY_MAPS, state: MemoryMap.Part },
  {
    first: MEMORY_OBJECT_BASE,
    words: MemoryObject.WORDS,
    count: MAX_MEMORY_OBJECTS,
    state: MemoryObject.Kind,
  },
  { first: PROC_BASE, words: P.WORDS, count: MOST_PROCS, state: P.State },
  { first: FILE_BASE, words: F.WORDS, count: MAX_FILES, state: F.Kind },
  { first: PIPE_BASE, words: Pipe.WORDS, count: MOST_PIPES, state: Pipe.State },
  { first: TERMINAL_BASE, words: T.WORDS, count: MAX_TERMINALS, state: T.State },
  {
    first: rows.EVENT_BASE,
    words: rows.Event.WORDS,
    count: rows.MAX_EVENTS,
    state: rows.Event.State,
  },
  {
    first: rows.TIMER_BASE,
    words: rows.Timer.WORDS,
    count: rows.MAX_TIMERS,
    state: rows.Timer.State,
  },
  {
    first: rows.SIGNAL_BASE,
    words: rows.SignalFile.WORDS,
    count: rows.MAX_SIGNAL_FILES,
    state: rows.SignalFile.State,
  },
  {
    first: rows.PROCESS_FILE_BASE,
    words: rows.ProcessFile.WORDS,
    count: rows.MAX_PROCESS_FILES,
    state: rows.ProcessFile.Life,
  },
  {
    first: rows.EPOLL_BASE,
    words: rows.Epoll.WORDS,
    count: rows.MAX_EPOLLS,
    state: rows.Epoll.State,
  },
  {
    first: rows.WATCH_BASE,
    words: rows.Watch.WORDS,
    count: rows.MAX_WATCHES,
    state: rows.Watch.Epoll,
  },
  {
    first: rows.INOTIFY_BASE,
    words: rows.Inotify.WORDS,
    count: rows.MAX_INOTIFY,
    state: rows.Inotify.State,
  },
  {
    first: rows.SOCKET_BASE,
    words: rows.Socket.WORDS,
    count: rows.MAX_SOCKETS,
    state: rows.Socket.State,
  },
  { first: rows.FIFO_BASE, words: rows.Fifo.WORDS, count: rows.MAX_FIFOS, state: rows.Fifo.Inode },
]
/** The table that a page has only when it asks for it. */
const groupRowsIn = (words: Int32Array): Rows => ({
  first: words[GroupsHead.GroupRows]! / Int32Array.BYTES_PER_ELEMENT,
  words: GroupRow.WORDS,
  count: words[GroupsHead.GroupRowCount]!,
  state: GroupRow.UsedFor,
})
/** Where the row with this word says whether it is free. */
function stateOf(all: readonly Rows[], word: number): number | undefined {
  const table = all.find(({ first, words, count }) => word >= first && word < first + words * count)
  if (!table) return undefined
  const { first, words, state } = table
  return first + Math.floor((word - first) / words) * words + state
}

/** The savepoint that knows nothing of readers. */
const SAVEPOINT = "lock::savepoint"
/**
 * Whether a savepoint comes while a file or the names are still closed to readers. If the change were refused after that, or its
 * Worker gone, nobody would let them in again. `list` is where the first word that is written down has its place.
 */
export function forgetsReaders(
  words: Int32Array,
  { base, inode, dentry }: KernelLayout,
  list: number,
  { within }: Site,
): boolean {
  if (!within.includes(SAVEPOINT)) return false
  const inodes = base + inode
  /** It is odd while a change runs. */
  const isSequence = (word: number): boolean =>
    word === base + Head.NAMES ||
    word === base + Head.MOVED ||
    (word >= inodes &&
      word < base + dentry &&
      (word - inodes) % InodeField.WORDS === InodeField.SEQ)
  const entries = Math.abs(words[base + Head.UNDO]!)
  for (let entry = 0; entry < entries; entry++) {
    const word = words[list + entry * 2]!
    if (isSequence(word) && (words[word]! & 1) !== 0) return true
  }
  return false
}

/** What stores and may not. */
export const strayStores = new Set<string>()
const reached = new Set<number>()

export const isStore = ({ kind, op }: Site): boolean =>
  kind === "store" || kind === "bulk" || (kind === "atomic" && !/Load|Fence|Notify|Wait/.test(op))
export const readSites = async (module = "kernel"): Promise<readonly Site[]> =>
  JSON.parse(
    new TextDecoder().decode(await coreFile(`checked/${module}-sites.json`)),
  ) as readonly Site[]

/** Busy is a separate lock. Its owner can return it without the kernel
 * lock. Burial also returns it after committing Torn. Undo cannot put a
 * dead owner back once a waiter has been notified. Check the exact field
 * and atomic instruction, including the row kind shared with file rows. */
function partLock(site: Site, word: number, words: Int32Array): boolean {
  if (word < MEMORY_OBJECT_BASE || word >= MEMORY_MAP_BASE) return false
  if ((word - MEMORY_OBJECT_BASE) % MemoryPart.WORDS !== MemoryPart.Busy) return false
  if (site.op !== "I32AtomicRmwCmpxchg") return false
  if (words[word - MemoryPart.Busy + MemoryPart.Kind] !== MemoryObjectKind.Part) return false
  return (
    site.within.includes("mappings::turns::unlock") ||
    site.within.includes("mappings::turns::mapping_busy")
  )
}

/** Busy guards Brings too, so whoever has it can raise the number without the kernel's lock. Nothing else in the
 * row may change there, and nothing in a part that is another Worker's or not full. */
function raisesOwnPart(site: Site, word: number, words: Int32Array, owner: number): boolean {
  if (site.op !== "I64AtomicStore") return false
  if (!site.within.includes("mappings::publication::mapping_publish")) return false
  if (word < MEMORY_OBJECT_BASE || word >= MEMORY_MAP_BASE) return false
  if ((word - MEMORY_OBJECT_BASE) % MemoryPart.WORDS !== MemoryPart.Brings) return false
  const row = word - MemoryPart.Brings
  return (
    words[row + MemoryPart.Kind] === MemoryObjectKind.Part &&
    words[row + MemoryPart.State] === PartState.Full &&
    words[row + MemoryPart.Busy] === owner
  )
}

/** Only the build for tests can be asked. */
export async function checkStores(core: string | undefined): Promise<void> {
  if (core !== Core.CHECKED) return
  const sites = await readSites()
  watch.stores = (tables: Tables, { kernel }: InWorker) => {
    const { at, worker } = kernel
    const words = new Int32Array(tables.tables.buffer)
    const [lock, count] = [at.base + Head.LOCK, at.base + Head.UNDO]
    const { area, undo } = addressesOf(tables, at, worker) as unknown as Record<string, number>
    const list = undo! >> 2
    const room = roomOf(at)
    /** The area of this Worker, and never that of another one, or the page's room. */
    const isPrivate = (address: number): boolean =>
      (address >= area! && address < area! + AREA.BYTES) ||
      (worker === PAGE_OWNER && address >= room && address < room + ROOM.BYTES)
    const rows = ROWS.concat(groupRowsIn(words))
    const isMine = (): boolean => (words[lock]! & LOCK_NUMBER) === kernel.worker + 1
    /** What a word said when this change began, if that is written down. */
    const before = (word: number): number | undefined => {
      const entries = Math.abs(words[count]!)
      for (let entry = 0; entry < entries; entry++)
        if (words[list + entry * 2] === word) return words[list + entry * 2 + 1]!
      return undefined
    }
    /** This change has freed the row itself, so an undo has to bring back all of it. */
    const isLost = (word: number, { within }: Site): boolean => {
      const state = within.includes(CONFIRMS) ? undefined : stateOf(rows, word)
      return state !== undefined && (before(state) ?? 0) !== 0
    }
    /** The lock, and the list itself. */
    const isOwn = (word: number): boolean =>
      word === lock || word === count || (word >= list && word < list + UNDO_PAIRS * 2)
    return (index, address) => {
      const site = sites[index]!
      reached.add(index)
      if (!isStore(site)) return
      const word = address >> 2
      const say = (what: string): void =>
        void strayStores.add(`${site.line} stores ${what}, in ${site.within.join(" < ")}`)
      // The page publishes this word independently of any change in progress, even its own.
      if (site.within.includes(LIMIT_MEMORIES)) {
        if (site.op !== ATOMIC_STORE || address !== G.MemoryLimit * WORD_BYTES)
          say("outside the atomic update of the page's memory limit")
        return
      }
      if (isPrivate(address)) return
      if (partLock(site, word, words)) return
      if (!isMine()) {
        if (raisesOwnPart(site, word, words, worker + 1)) return
        if (!isIn(WITHOUT_LOCK, site)) say("without the lock")
        return
      }
      if (word === count && forgetsReaders(words, at, list, site))
        return say("a savepoint while readers wait, which only `Edit::savepoint` lets in")
      if (isOwn(word) || before(word) !== undefined || isIn(NOT_WRITTEN_DOWN, site)) return
      if (!isFill(site)) say("something that is not written down")
      else if (isLost(word, site)) say("into a row that the same change has freed")
    }
  }
}
/** The same for one of several parts in this process. What stores and may not is wrong in that part. */
export async function withStoresChecked(part: () => Promise<PartResult>): Promise<PartResult> {
  strayStores.clear()
  await checkStores(Core.CHECKED)
  try {
    const { text, bad } = await part()
    return { text, bad: bad.concat(Array.from(strayStores)) }
  } finally {
    watch.stores = undefined
    await saveReached()
  }
}
/** For `listed.ts`, when it asks for that. Each process has a file of its own there. */
export async function saveReached(): Promise<void> {
  const directory = process.env.LAB_REACHED
  if (directory)
    await Bun.write(`${directory}/${process.pid}.json`, JSON.stringify(Array.from(reached)))
}
