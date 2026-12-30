/** What somebody else does to the files of a start, and how the start may end then. */
import { ETXTBSY, Open } from "../../../../kernel/abi/wire.ts"
import { type Order, Making } from "../../../../kernel/core/making.ts"
import { Errno } from "../../../../kernel/tables/layout.ts"
import { type Done, type OtherProcess, patient, whole } from "./other-process.ts"
import { bytesOf, LOOKED_AT, ONE, OTHER, SYSTEM, TWO } from "./programs.ts"

export const [RUNNABLE, PRIVATE] = [0o755, 0o644]
const FILES = ["one", "two", "new", "private", "script", "other-script"]
const LINKS = ["l", "to-two", "to-private", "to-system", "first/l", "none/l"]
/** The files of one start, in a folder of their own. `l` is a link to `one`, and `first/l` one to `two`. */
export async function put(other: OtherProcess, dir: string): Promise<void> {
  const programs = [
    ["one", ONE, RUNNABLE],
    ["two", TWO, RUNNABLE],
    ["new", TWO, RUNNABLE],
    ["private", TWO, PRIVATE],
    ["script", bytesOf("#!l\n"), RUNNABLE],
    ["other-script", bytesOf("#!two\n"), RUNNABLE],
  ] as const
  const links = [
    ["l", "one"],
    ["to-two", "two"],
    ["to-private", "private"],
    ["to-system", "/usr/bin/system"],
    ["first/l", "../two"],
  ] as const
  for (const name of ["", "/first", "/none"]) await whole(() => other.mkdir(`${dir}${name}`))
  for (const [name, bytes, mode] of programs)
    await whole(() => other.write(`${dir}/${name}`, Open.CREAT | Open.TRUNC, bytes, mode))
  for (const [name, target] of links) await whole(() => other.symlink(target, `${dir}/${name}`))
}
/** A program that the page has and whose bytes it brings when somebody wants them. `source` stands for them. */
export const later = (path: string, source: Int32Array, size: number): Order => ({
  kind: Making.LATER,
  path,
  mode: RUNNABLE,
  size,
  source,
  isOfImage: true,
})
/** Whatever is left of them. */
export async function clear(other: OtherProcess, dir: string): Promise<void> {
  for (const name of FILES.concat(LINKS)) await patient(() => other.unlink(`${dir}/${name}`))
}
export interface Change {
  readonly name: string
  readonly does: (other: OtherProcess, dir: string) => Done
  /** How the start may end that this happens in. The first is how one ends that comes afterwards. */
  readonly ends: readonly [after: number, ...meanwhile: number[]]
  /** What `one` is afterwards. */
  readonly after: number
}
export const moves = (from: string, to: string) => (other: OtherProcess, dir: string) =>
  other.rename(`${dir}/${from}`, `${dir}/${to}`)
export const CHANGES: readonly Change[] = [
  {
    name: "a link leads to another program",
    does: moves("to-two", "l"),
    ends: [OTHER, LOOKED_AT],
    after: LOOKED_AT,
  },
  {
    name: "a link leads to a program of the system",
    does: moves("to-system", "l"),
    ends: [SYSTEM, LOOKED_AT],
    after: LOOKED_AT,
  },
  {
    name: "a link leads to a program that nobody may run",
    does: moves("to-private", "l"),
    ends: [Errno.ACCES, LOOKED_AT],
    after: LOOKED_AT,
  },
  {
    name: "another file gets its name",
    does: moves("new", "one"),
    ends: [OTHER, LOOKED_AT],
    after: OTHER,
  },
  {
    name: "somebody writes over the file",
    does: (other, dir) => other.write(`${dir}/one`, 0, TWO),
    ends: [OTHER, LOOKED_AT, ETXTBSY],
    after: OTHER,
  },
  {
    name: "somebody empties the file",
    does: (other, dir) => other.write(`${dir}/one`, Open.TRUNC, new Uint8Array(0)),
    ends: [Errno.NOEXEC, LOOKED_AT, ETXTBSY],
    after: Errno.NOEXEC,
  },
  {
    name: "the file is removed",
    does: (other, dir) => other.unlink(`${dir}/one`),
    ends: [Errno.NOENT, LOOKED_AT],
    after: Errno.NOENT,
  },
  {
    name: "nobody may run the file any more",
    does: (other, dir) => other.chmod(`${dir}/one`, PRIVATE),
    ends: [Errno.ACCES, LOOKED_AT],
    after: Errno.ACCES,
  },
]
export const SCRIPT_CHANGES: readonly Change[] = [
  {
    name: "another script gets its name",
    does: moves("other-script", "script"),
    ends: [OTHER, LOOKED_AT],
    after: LOOKED_AT,
  },
  {
    name: "a program gets its name",
    does: moves("new", "script"),
    ends: [OTHER, LOOKED_AT],
    after: LOOKED_AT,
  },
]
export const FIRST_CHANGE: Change = {
  name: "the one in the first folder is removed",
  does: (other, dir) => other.unlink(`${dir}/first/l`),
  ends: [LOOKED_AT],
  after: LOOKED_AT,
}
export const NONE_CHANGE: Change = {
  name: "the first folder gets one too",
  does: moves("new", "none/l"),
  ends: [OTHER, LOOKED_AT],
  after: LOOKED_AT,
}
