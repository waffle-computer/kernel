/** Trees and paths by chance, for the scripts of this folder that compare how both versions follow a path. */
import { Making } from "../../../kernel/core/making.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import { AT_CWD, type World } from "../world.ts"
import type { Dice } from "./dice.ts"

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
export function grow(world: World, dice: Dice, growth = EVERYTHING): void {
  const modes = growth.hasClosed ? MODES : MODES_OPEN
  const { root } = world
  root.mkdir(TOP)
  const directories = [TOP]
  for (let i = 0; i < NAMES; i++) {
    const name = `${dice.of(directories)}/${dice.of(OWN_NAMES)}`
    const kind = dice.below(8)
    const isDirectory = kind < 4
    const errno = isDirectory
      ? newDirectory(world, name)
      : growLeaf(world, dice, name, kind, growth)
    if (errno < 0) continue
    if (isDirectory) directories.push(name)
    const isOther = kind === 7
    if (!isOther) giveTo(world, name, dice.of(OWNERS))
    if (isDirectory) root.chmod(name, dice.of(modes))
  }
}
const newDirectory = ({ by, tasks }: World, name: string): number =>
  by.mkdir(tasks[0]!, AT_CWD, name, 0o755)
/** The group is always that of the programs. An order changes the group only together with the owner. */
function giveTo(world: World, path: string, uid: number): void {
  for (const owner of [USER, uid])
    world.tryMaking({ kind: Making.ATTRIBUTES, path, owner: { uid: owner, gid: USER } })
}
function growLeaf(world: World, dice: Dice, name: string, kind: number, growth: Growth): number {
  const start = dice.of([`${TOP}/`, "", ""])
  if (kind === 4) {
    const target = `${start}${pathBy(dice, 3, growth)}`
    return world.by.symlink(world.tasks[0]!, target, AT_CWD, name)
  }
  if (kind === 7) return world.root.link(`${TOP}/${pathBy(dice, 4, growth)}`, name)
  const bytes = Uint8Array.of(1)
  return world.tryMaking({ kind: Making.TEXT, path: name, mode: 0o644, bytes, replaces: true })
}
