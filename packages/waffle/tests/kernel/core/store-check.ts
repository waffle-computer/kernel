/**
 * Whether the module changes the tables only while its Worker has the lock, and only what it has written down before. The build
 * for tests pauses before each store, copy and fill, and says there which line of the source it is. A test calls `checkStores`
 * before it makes a world, and asks for `strayStores` at its end. `saveReached` says which lines it came to, so that `listed.ts`
 * can name those that no test has come to.
 */
import { LOCK_NUMBER, UNDO_PAIRS } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { addressesOf } from "../../../kernel/core/tables.ts"
import { type CombinedCalls, Head } from "../core.ts"
import { Core } from "./builds.ts"
import { coreFile } from "./files.ts"
import { watch } from "./version.ts"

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
/** Functions of the source that change something without the lock, each with its file. */
const WITHOUT_LOCK: Reasons = {
  "calls::change_mask": "the mask of the calling thread, which only it changes",
  "reads::step_alone": "the position in a file that no other process has",
  "reads::mark_used": "a hint for the disk Worker",
  "reads::ask_and_wait": "the word on which the disk Worker sleeps",
  "reads::put_question": "the question for the disk Worker, which is the process's own",
  "reads::file_over": "the same",
  "lock::take": "the lock itself",
  "lock::release": "the lock itself, and what wakes others",
  "lock::release_for": "the lock itself",
  "lock::wake_all": "words that only wake others",
  "change::tell_disk": "the word on which the disk Worker sleeps",
}
/** Functions of `ground` that work on the list itself, or on words that no undo may put back. */
const NOT_WRITTEN_DOWN: Reasons = {
  "undo::undo": "puts back what the list says",
  "undo::settle": "the same for somebody who is gone",
  "change::let_readers_in": "sequence words, once the change is done",
  "change::tell_disk": "the word on which the disk Worker sleeps, once the change is done",
  "change::count_change": "one change too many for the disk does no harm",
}
/** What goes through these is always written down. */
const WRITTEN = /^(lock::set|undo::put)$/
/** Whoever stores in another way under the lock says here why no undo has to put that back. */
const FILLS: Reasons = {
  "create::make": "rows that are free until their last word",
  "create::fill": "the same",
  "create::put_name": "the same",
  "create::take_time": "the last time that was given out, which only grows",
  "ends::drop_file": "a hint where a free row may be",
  "ends::stop_waiting": "stores once more what is there",
  "files::go": "the list of free handles, and a hint",
  "files::make": "rows that are free until their last word, and a hint",
  "pipes::close_end": "a hint where a free row may be",
  "pipes::make": "a row that is free until its last word, and a hint",
  "pipes::new_file": "the same",
  "processes::be_born": "what `/proc` tells about a process that has not begun",
  "processes::fill_as_parent": "a row that is free until its last word",
  "processes::make_child": "the same",
  "reads::mark_used": "a hint for the disk Worker",
  "reads::step_shared": "the position in a file, in one store",
  "signals::send_to": "stores once more what is there",
}
/** The same for bytes. The words that these change are written down. */
const FILLS_BYTES: Reasons = {
  "create::put_words": "a part of a name that is free until its last word",
  "pipes::grow": "a block that is nobody's until the row names it",
  "pipes::write_from_stage": "room in a pipe that its row does not count yet",
}
const OF_GROUND = /^(word|bytes|free|rows|undo|change|lock|tables::\w+)::/
/** The function that asks for a store, and not the one of `ground` that makes it. */
export const ownerOf = ({ within }: Site): string =>
  within.find((name) => !OF_GROUND.test(name)) ?? ""
const isIn = (reasons: Reasons, { within }: Site): boolean => within.some((name) => name in reasons)
function isFill(site: Site): boolean {
  if (site.within.some((name) => WRITTEN.test(name))) return false
  const owner = ownerOf(site)
  return owner in FILLS || (owner in FILLS_BYTES && site.within[0]!.startsWith("bytes::"))
}

/** What stores and may not. */
export const strayStores = new Set<string>()
const reached = new Set<number>()

export const isStore = ({ kind, op }: Site): boolean =>
  kind === "store" || kind === "bulk" || (kind === "atomic" && !/Load|Fence|Notify|Wait/.test(op))
export const readSites = async (): Promise<readonly Site[]> =>
  JSON.parse(
    new TextDecoder().decode(await coreFile("checked/kernel-sites.json")),
  ) as readonly Site[]

/** Only the build for tests can be asked. */
export async function checkStores(core: string | undefined): Promise<void> {
  if (core !== Core.CHECKED) return
  const sites = await readSites()
  watch.stores = (tables: WebAssembly.Memory, { kernel }: CombinedCalls) => {
    const { at } = kernel
    const words = new Int32Array(tables.buffer)
    const [lock, count] = [at.base + Head.LOCK, at.base + Head.UNDO]
    const { areas, undo } = addressesOf(tables, at) as unknown as Record<string, number>
    const list = undo! >> 2
    const isMine = (): boolean => (words[lock]! & LOCK_NUMBER) === kernel.worker + 1
    const isWrittenDown = (word: number): boolean => {
      const entries = Math.abs(words[count]!)
      for (let entry = 0; entry < entries; entry++)
        if (words[list + entry * 2] === word) return true
      return false
    }
    /** The lock, and the list itself. */
    const isOwn = (word: number): boolean =>
      word === lock || word === count || (word >= list && word < list + UNDO_PAIRS * 2)
    return (index, address) => {
      const site = sites[index]!
      reached.add(index)
      // The Worker's own area lies behind the tables.
      if (!isStore(site) || address >= areas!) return
      const word = address >> 2
      const say = (what: string): void =>
        void strayStores.add(`${site.line} stores ${what}, in ${site.within.join(" < ")}`)
      if (!isMine()) {
        if (!isIn(WITHOUT_LOCK, site)) say("without the lock")
        return
      }
      if (isOwn(word) || isWrittenDown(word) || isIn(NOT_WRITTEN_DOWN, site) || isFill(site)) return
      say("something that is not written down")
    }
  }
}
/** For `listed.ts`, when it asks for that. Each process has a file of its own there. */
export async function saveReached(): Promise<void> {
  const directory = process.env.LAB_REACHED
  if (directory)
    await Bun.write(`${directory}/${process.pid}.json`, JSON.stringify(Array.from(reached)))
}
