/** Where rooted paths begin, for the scripts of this folder that compare how both versions follow them. */
import { PathHow } from "../../../kernel/core/shared-numbers.ts"
import { End, Links, type Start } from "../../../kernel/page/own/rooted/walk.ts"
import { Making } from "../../../kernel/core/making.ts"
import { FileType, type Stat as StoreStat } from "../../../kernel/tables/files.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import type { World } from "../world.ts"
import type { Dice } from "./dice.ts"
import { pathBy, TOP } from "./grown-tree.ts"

const MODE = 0o755

/** The same bits as in `walk.ts`, written down once more. */
export function howOf({ links, user, volume }: Start, end: End): number {
  const ofLinks = { followed: 0, relative: PathHow.LINKS_RELATIVE, none: PathHow.LINKS_NONE }
  return (
    PathHow.IS_ROOTED |
    ofLinks[links] |
    (volume === undefined ? 0 : PathHow.ONE_VOLUME) |
    (end === End.FILE ? PathHow.FOLLOWED : 0) |
    (user === USER ? PathHow.AS_USER : 0)
  )
}
export const startAt = ({ row, ino, volume }: StoreStat, links: Links = Links.FOLLOWED): Start => ({
  row,
  ino,
  volume,
  links,
  user: 0,
})

/** Somewhere in the tree another volume begins, with a tree of its own. */
export function mountIn(world: World, dice: Dice): void {
  const { root } = world
  const at = `${TOP}/${pathBy(dice, 2)}`
  const seen = root.stat(at)
  const isFree = typeof seen !== "number" && seen.type === FileType.DIR
  if (!isFree || seen.ino === root.look(TOP).ino) return
  const pages = world.at.pages / 4
  if (world.tryMaking({ kind: Making.MOUNT, path: at, mode: MODE, pages }) < 0) return
  root.mkdir(`${at}/a`)
  root.symlink("/b", `${at}/b`)
}
