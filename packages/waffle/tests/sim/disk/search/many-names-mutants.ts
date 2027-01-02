import { diskFile, kernelFile } from "../sources.ts"
import { NamesCheck } from "./checks.ts"
import { FIRST_PROCESS_LOAD } from "../../../../kernel/tables/memory.ts"
import { Head, LoadField, LoadState } from "../../../../kernel/tables/store.ts"
import type { SearchMutant } from "./suite.ts"

const NAMES = kernelFile("core", "disk", "names.ts")
const FILES = kernelFile("core", "files-in-rust.ts")
/** More than there are processes here. */
const PROCESSES = 8
const FIRST_LOAD = Head.LOADS + FIRST_PROCESS_LOAD * LoadField.WORDS
/** Whether some other call has asked the disk Worker for something and has no answer yet. */
const SOMEBODY_ASKS = `Array.from({ length: ${PROCESSES} }, (_, slot) => ${FIRST_LOAD} + slot * ${LoadField.WORDS}).some(
      (at) => this.core.kernel.words[this.core.kernel.at.base + at] === ${LoadState.ASKED},
    )`
/** Needs nothing that could be missing. */
export const READ_FAILS: SearchMutant = {
  name: "read-fails-while-another-call-waits",
  caughtBy: NamesCheck.REPLIES,
  file: FILES,
  find: "  read(handle: number, into: Uint8Array, place: number): number | undefined {\n",
  replace: `  read(handle: number, into: Uint8Array, place: number): number | undefined {
    if (${SOMEBODY_ASKS}) return -Errno.NOMEM
`,
}
/** Needs only names that are in memory, or have room there. */
export const OPEN_FAILS: SearchMutant = {
  name: "open-fails-while-another-call-waits",
  caughtBy: NamesCheck.REPLIES,
  file: FILES,
  find: "    const follow = flags & OpenFlag.NOFOLLOW ? 0 : FOLLOW\n",
  replace: `    const follow = flags & OpenFlag.NOFOLLOW ? 0 : FOLLOW
    if (${SOMEBODY_ASKS}) return -Errno.NOMEM
`,
}

/** In the TypeScript around the core. Those in the core are in `rust/name-faults.ts`. */
export const nameMutants: readonly SearchMutant[] = [
  READ_FAILS,
  OPEN_FAILS,
  {
    name: "only-half-the-table-is-filled",
    file: kernelFile("core", "disk", "away.ts"),
    caughtBy: NamesCheck.ONCE,
    find: "from < names.length; from += AWAY_WORDS",
    replace: "from < names.length / 2; from += AWAY_WORDS",
  },
  {
    name: "a-listing-omits-changes",
    file: kernelFile("core", "disk", "listings.ts"),
    caughtBy: NamesCheck.LISTS,
    find: "        this.addNew({ ...listing, cookie: last })",
    replace: "",
  },
  {
    // A power cut between the two leaves files without what was written into them.
    name: "save-names-files-before-their-contents",
    caughtBy: NamesCheck.STATE,
    file: diskFile("disk.ts"),
    find: "  private saveChanges(copies: readonly Copy[], isCommit: boolean): void {\n",
    replace: `  private saveChanges(copies: readonly Copy[], isCommit: boolean): void {
    if (isCommit && copies.length > 0) this.saveChanges([], true)
`,
  },
  {
    name: "one-name-stays-away-when-its-folder-comes",
    caughtBy: NamesCheck.ONCE,
    file: NAMES,
    find: "    const names = this.read(file)\n",
    replace: "    const names = this.read(file)?.slice(1)\n",
  },
  {
    // All names, counts and links are right then, and a write goes into the wrong file.
    name: "two-names-come-with-each-others-files",
    caughtBy: NamesCheck.ONCE,
    file: NAMES,
    find: "    const names = namesIn(this.given.index, directory)\n",
    replace: `    const isPlain = (one?: SavedEntry) => one?.inode[Saved.NLINK] === 1
    const names = namesIn(this.given.index, directory)?.map((one, i, all) => {
      const other = all[i ^ 1]
      if (!isPlain(one) || !isPlain(other)) return one
      return { ...other!, cookie: one.cookie, length: one.length, name: one.name }
    })
`,
  },
  {
    // Whoever needs them hears that memory is too small, and there is a row for each.
    name: "names-come-only-with-rows-to-spare",
    caughtBy: NamesCheck.REPLIES,
    file: NAMES,
    find: "const shared = this.rowOf(entry.file)",
    replace:
      "if (!this.room.makeRoom({ inodes: 64, entries: 1 })) return -Errno.NOSPC\n      const shared = this.rowOf(entry.file)",
  },
  {
    // It has names that are gone, and lacks those that came meanwhile.
    name: "listing-goes-on-with-the-names-of-its-start",
    caughtBy: NamesCheck.LISTS,
    file: FILES,
    find: "  readdir(handle: number, after: number, each: DirSink): number | undefined {\n",
    replace: `  readdir(handle: number, after: number, each: DirSink): number | undefined {
    const own = this.opened.get(handle) as { names?: Parameters<DirSink>[] } | undefined
    if (after === 0 || !own?.names) {
      const names: Parameters<DirSink>[] = []
      const answer = this.namesNow(handle, 0, (...one) => names.push(one) > 0)
      if (answer !== 0 || !own) return answer
      own.names = names
    }
    for (const one of own.names.filter(([, , , next]) => next > after)) if (!each(...one)) break
    return 0
  }
  private namesNow(handle: number, after: number, each: DirSink): number | undefined {
`,
  },
]
