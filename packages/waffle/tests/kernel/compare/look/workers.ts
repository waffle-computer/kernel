/** The Workers of a system, the memories that they have, and what they have asked the disk and the page for. */
import {
  AskField,
  Head,
  IS_RETIRED,
  LOAD_HASH,
  LOAD_LIST,
  LOAD_NAMES,
  LOAD_TABLE,
  LOAD_ROOM,
  LoadField,
  LoadState,
} from "../../../../kernel/tables/store.ts"
import {
  DISK_OWNER,
  M,
  MAX_MEMORIES,
  MAX_WORKERS,
  MEMORY_BASE,
  PAGE_OWNER,
  W,
  WORKER_BASE,
} from "../../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../../kernel/tables/memory.ts"
import { KernelRows } from "../../core.ts"
import type { Part, Seen } from "./seen.ts"
import { fieldsOf, named, rowOf } from "./words.ts"

const { Doing, KNOWN_BASE, KNOWN_WORDS, Knows, MemoryState, PROGRAM_WORDS, WorkerState } =
  KernelRows
const WORKER = fieldsOf(W, { State: named(WorkerState), Doing: named(Doing) }, ["Wake", "Woken"])
const MEMORY = fieldsOf(M, { State: named(MemoryState) }, [])
const KNOWLEDGE = [
  ["can start the programs", Knows.Start],
  ["can go on with forks of", Knows.Forks],
  ["can go on with all forks of", Knows.AllForks],
] as const
const WORD_BITS = 32

const upTo = (count: number): readonly number[] => Array.from({ length: count }, (_, i) => i)
const [MASKS, BITS] = [upTo(PROGRAM_WORDS), upTo(WORD_BITS)]
/** The numbers of the programs in a mask of several words, of which most are 0. */
const programsIn = (words: Int32Array, at: number): string =>
  MASKS.filter((word) => words[at + word] !== 0)
    .flatMap((word) =>
      BITS.filter((bit) => (words[at + word]! & (1 << bit)) !== 0).map(
        (bit) => word * WORD_BITS + bit,
      ),
    )
    .join(" ")
/** The lock knows a Worker by its number plus one. */
const markOf = ({ words, at }: Seen, worker: number): number =>
  words[at.base + Head.RETIRED + worker + 1]!

export const workers: Part = (seen, all) => {
  const { words } = seen
  for (let worker = 0; worker < MAX_WORKERS; worker++) {
    const row = WORKER_BASE + worker * W.WORDS
    // Some words of one that isn't there stay for the next one with its number.
    const said = rowOf(words, row, WORKER)
    const mark = markOf(seen, worker)
    if (mark & IS_RETIRED) said["may change nothing more"] = ""
    if (mark >>> 1 !== 0) said["began again"] = `${mark >>> 1} times`
    for (const [name, kind] of KNOWLEDGE) {
      const programs = programsIn(words, KNOWN_BASE + worker * KNOWN_WORDS + kind * PROGRAM_WORDS)
      if (programs !== "") said[name] = programs
    }
    const files = seen.files.openFor(worker)
    if (files.length > 0) said["has open"] = files.join(" and ")
    if (Object.keys(said).length > 0) all.set(`worker ${worker}`, said)
  }
}
export const memories: Part = ({ words }, all) => {
  for (let i = 0; i < MAX_MEMORIES; i++) {
    const row = MEMORY_BASE + i * M.WORDS
    if (words[row + M.State] !== 0) all.set(`memory ${i}`, rowOf(words, row, MEMORY))
  }
}

/** Who has a row for questions: the owners of the lock, and then the processes. */
function askerAt({ processes }: Seen, row: number): string {
  if (row >= FIRST_PROCESS_LOAD) return processes.nameAt(row - FIRST_PROCESS_LOAD)
  if (row === PAGE_OWNER + 1) return "the page"
  return row === DISK_OWNER + 1 ? "the disk Worker" : `worker ${row - 1}`
}
function wanted({ files }: Seen, inode: number, first: number, count: number): string {
  if (first === LOAD_ROOM) return "room"
  const file = files.pathOf(inode) ?? "a file without a name"
  if (first === LOAD_NAMES) return `the names in ${file}`
  if (first === LOAD_TABLE) return `the name table of ${file}`
  if (first === LOAD_HASH) return `hash ${count} in ${file}`
  if (first === LOAD_LIST) return `a listing of ${file} behind ${count}`
  return `${count} pages of ${file} from ${first} on`
}
export const questions: Part = (seen, all) => {
  const { words, at, files } = seen
  for (let i = 0; Head.LOADS + i * LoadField.WORDS < at.undo; i++) {
    const row = at.base + Head.LOADS + i * LoadField.WORDS
    const word = (field: number): number => words[row + field]!
    if (word(LoadField.STATE) !== LoadState.NONE) {
      const errno = word(LoadField.ERRNO)
      all.set(`${askerAt(seen, i)} at the disk`, {
        [word(LoadField.STATE) === LoadState.DONE ? "was brought" : "asks for"]: wanted(
          seen,
          word(LoadField.INODE),
          word(LoadField.FIRST),
          word(LoadField.COUNT),
        ),
        ...(errno !== 0 && { errno: String(errno) }),
      })
    }
    const asked = word(AskField.STATE)
    if (asked === 0) continue
    const file = files.pathOfNumber(word(AskField.WHAT)) ?? `file ${word(AskField.WHAT)}`
    const name = word(AskField.NAME)
    all.set(`${askerAt(seen, i)} at the page`, {
      [asked > 0 ? "question" : "answer"]: String(asked),
      for: name === 0 ? file : `a name in ${file} (#${(name >>> 0).toString(16)})`,
    })
  }
}
