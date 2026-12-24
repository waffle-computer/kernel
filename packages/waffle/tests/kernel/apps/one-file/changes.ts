/** What somebody else does to the files of a start, and how the start may end then. */
import { ETXTBSY } from "../../../../kernel/abi/wire.ts"
import { Errno, type Files, OpenFlag, ROOT_INO } from "../../core.ts"
import { bytesOf, LOOKED_AT, ONE, OTHER, SYSTEM, TWO } from "./programs.ts"

export const [RUNNABLE, PRIVATE] = [0o755, 0o644]
const FILES = ["one", "two", "new", "private", "script", "other-script"]
const LINKS = ["l", "to-two", "to-private", "to-system", "first/l", "none/l"]
/** The files of one start, in a folder of their own. `l` is a link to `one`, and `first/l` one to `two`. */
export async function put(files: Files, dir: string): Promise<void> {
  await files.patient(() => files.makeDirs(`${dir}/first`))
  await files.patient(() => files.makeDirs(`${dir}/none`))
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
  for (const [name, bytes, mode] of programs) await files.put(`${dir}/${name}`, bytes, mode)
  for (const [name, target] of links)
    await files.patient(() => files.symlink(target, ROOT_INO, `${dir}/${name}`))
}
/** Whatever is left of them. */
export async function clear(files: Files, dir: string): Promise<void> {
  for (const name of FILES.concat(LINKS))
    await files.patient(() => files.unlink(ROOT_INO, `${dir}/${name}`))
}
export interface Change {
  readonly name: string
  /** `BLOCK` when the disk has to bring something first. Then it is done again from the beginning. */
  readonly does: (files: Files, dir: string) => number
  /** How the start may end that this happens in. The first is how one ends that comes afterwards. */
  readonly ends: readonly [after: number, ...meanwhile: number[]]
  /** What `one` is afterwards. */
  readonly after: number
}
export const moves = (from: string, to: string) => (files: Files, dir: string) =>
  files.rename(ROOT_INO, `${dir}/${from}`, ROOT_INO, `${dir}/${to}`)
/** Opens the file, writes over it from its beginning, and closes it. */
function overwrite(files: Files, path: string, flags: number, bytes: Uint8Array): number {
  const handle = files.open(ROOT_INO, path, OpenFlag.WRITE | flags, 0)
  if (handle < 0) return handle
  let count = 0
  for (let at = 0; at < bytes.length && count >= 0; at += count)
    count = files.write(handle, bytes.subarray(at), at)
  files.close(handle)
  return Math.min(count, 0)
}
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
    does: (files, dir) => overwrite(files, `${dir}/one`, 0, TWO),
    ends: [OTHER, LOOKED_AT, ETXTBSY],
    after: OTHER,
  },
  {
    name: "somebody empties the file",
    does: (files, dir) => overwrite(files, `${dir}/one`, OpenFlag.TRUNC, new Uint8Array(0)),
    ends: [Errno.NOEXEC, LOOKED_AT, ETXTBSY],
    after: Errno.NOEXEC,
  },
  {
    name: "the file is removed",
    does: (files, dir) => files.unlink(ROOT_INO, `${dir}/one`),
    ends: [Errno.NOENT, LOOKED_AT],
    after: Errno.NOENT,
  },
  {
    name: "nobody may run the file any more",
    does: (files, dir) => files.chmod(ROOT_INO, `${dir}/one`, PRIVATE),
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
  does: (files, dir) => files.unlink(ROOT_INO, `${dir}/first/l`),
  ends: [LOOKED_AT],
  after: LOOKED_AT,
}
export const NONE_CHANGE: Change = {
  name: "the first folder gets one too",
  does: moves("new", "none/l"),
  ends: [OTHER, LOOKED_AT],
  after: LOOKED_AT,
}
