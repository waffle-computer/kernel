import { kernelFile } from "../sources.ts"
import { NamesCheck } from "./checks.ts"
import type { SearchMutant } from "./suite.ts"

const NAMES = kernelFile("core", "disk", "names.ts")

/** In the TypeScript around the core. Those in the core are in `rust/name-faults.ts`. */
export const nameMutants: readonly SearchMutant[] = [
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
    find: "this.letSomeGo(free, most, keep));\n    return this.hasRoom(wanted)\n",
    replace: "this.letSomeGo(free, most, keep));\n    return this.hasRoom(most)\n",
  },
  {
    // It has names that are gone, and lacks those that came meanwhile.
    name: "listing-goes-on-with-the-names-of-its-start",
    caughtBy: NamesCheck.LISTS,
    file: kernelFile("core", "files-in-rust.ts"),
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
