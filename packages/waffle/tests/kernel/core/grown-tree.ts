/** Trees and paths by chance, for the scripts of this folder that compare how both versions follow a path. */
import { Errno, type Files, ROOT_INO, USER } from "../core.ts"
import type { Dice } from "./together.ts"

export const TOP = "/tree"
const NAMES = 40
/** Few names, so that a path by chance often leads somewhere. */
const STEPS = ["a", "a", "b", "b", "c", "..", ".", ""] as const
const STEPS_DOWN = ["a", "a", "b", "b", "c", ""] as const
const OWN_NAMES = ["a", "b", "c"] as const
const MODES_OPEN: readonly number[] = [0o755, 0o755, 0o777, 0o775, 0o1777]
/** With one that lets only the owner search. */
const MODES = MODES_OPEN.concat(0o700)
const OWNERS = [0, 0, 0, USER] as const

/** What a tree has. */
export interface Growth {
  /** Whether some directories may only be searched by their owner. */
  readonly hasClosed: boolean
  /** Whether links and paths go through `.` and `..`. */
  readonly hasDots: boolean
}
const EVERYTHING: Growth = { hasClosed: true, hasDots: true }

export const pathBy = (dice: Dice, most: number, { hasDots } = EVERYTHING): string =>
  Array.from({ length: 1 + dice.below(most) }, () =>
    dice.of<string>(hasDots ? STEPS : STEPS_DOWN),
  ).join("/")

/** Directories, files, links and second names, some of them by a program. */
export function grow(files: Files, dice: Dice, growth = EVERYTHING): void {
  const modes = growth.hasClosed ? MODES : MODES_OPEN
  files.actFor(0, 0)
  files.mkdir(ROOT_INO, TOP, 0o755)
  const directories = [TOP]
  for (let i = 0; i < NAMES; i++) {
    const name = `${dice.of(directories)}/${dice.of(OWN_NAMES)}`
    const kind = dice.below(8)
    const isDirectory = kind < 4
    const errno = isDirectory
      ? files.mkdir(ROOT_INO, name, 0o755)
      : growLeaf(files, dice, name, kind, growth)
    if (errno < 0) continue
    if (isDirectory) directories.push(name)
    const isOther = kind === 7
    if (!isOther) files.chown(ROOT_INO, name, dice.of(OWNERS), USER)
    if (isDirectory) files.chmod(ROOT_INO, name, dice.of(modes))
  }
}
function growLeaf(files: Files, dice: Dice, name: string, kind: number, growth: Growth): number {
  const start = dice.of([`${TOP}/`, "", ""])
  if (kind === 4) return files.symlink(`${start}${pathBy(dice, 3, growth)}`, ROOT_INO, name)
  if (kind === 7) return files.link(ROOT_INO, `${TOP}/${pathBy(dice, 4, growth)}`, ROOT_INO, name)
  try {
    files.putNow(name, Uint8Array.of(1))
    return 0
  } catch {
    return -Errno.EXIST
  }
}
