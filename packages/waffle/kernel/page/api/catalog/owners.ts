/** Which paths have a program, until everything about it is gone. */
import { ProgramConflictError } from "../../types/programs.ts"
import { directoryOf } from "./definition.ts"
import type { Entry } from "./installer.ts"

export class Owners {
  /** Without an entry when the code that makes one is still on its way. */
  private readonly all = new Map<string, Entry | undefined>()

  /** Directories with programs, those first that got one first. */
  get directories(): readonly string[] {
    return directoriesOf(Array.from(this.all.keys()))
  }
  entries(): readonly Entry[] {
    const all = new Set(this.all.values())
    return Array.from(all).filter((entry) => entry !== undefined)
  }
  at(path: string): Entry | undefined {
    return this.all.get(path)
  }
  /** All or none. */
  claim(paths: readonly string[]): void {
    const taken = paths.find((path) => this.all.has(path))
    if (taken !== undefined) throw new ProgramConflictError(taken, "already registered")
    for (const path of paths) this.all.set(path, undefined)
  }
  /** Whoever has claimed them gives them to its program. */
  give(entry: Entry): void {
    for (const path of entry.paths) this.all.set(path, entry)
  }
  free(paths: readonly string[]): void {
    for (const path of paths) this.all.delete(path)
  }
}
export const directoriesOf = (paths: readonly string[]): readonly string[] =>
  Array.from(new Set(paths.map(directoryOf)))
