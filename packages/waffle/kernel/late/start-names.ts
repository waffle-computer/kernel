/** The names that a start looks for in a saved volume, and without which it fails. */

export interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  /** Where the files are that the build has made for its `fork`, as seen from the manifest. First the usual one. */
  readonly copies?: readonly string[]
}
/** Every program may write there. */
export const OPEN_DIRS = ["/tmp", "/home/user", "/work"] as const
/** Begins empty with every start, also in a saved volume. Only the owner of a file there can take its name away, as on Linux. */
export const TEMPORARY = { path: "/tmp", mode: 0o1777 } as const

/** All names of a program. The shell also has the one that others ask for. */
export const pathsOf = ({ id, path, aliases }: ProgramRow): string[] =>
  [path].concat(aliases, id === "dash" ? "/bin/sh" : [])
export const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf("/"))
/** One of the paths in each folder that has any. */
export const oneInEach = (paths: readonly string[]): string[] =>
  Array.from(new Map(paths.map((path) => [directoryOf(path), path])).values())
