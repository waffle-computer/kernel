/** Where rooted paths begin, for the scripts of this folder that compare how both versions follow them. */
import { PathHow } from "../../../kernel/core/shared-numbers.ts"
import { End, Links, type Start } from "../../../kernel/page/own/rooted/walk.ts"
import { type Files, FileType, newStat, ROOT_INO, type StoreStat, USER, Volumes } from "../core.ts"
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
export function mountIn(files: Files, dice: Dice): void {
  files.actFor(0, 0)
  const at = `${TOP}/${pathBy(dice, 2)}`
  const stat = newStat()
  const isFree = files.stat(ROOT_INO, at, true, stat) === 0 && stat.type === FileType.DIR
  if (!isFree || files.pathOf(stat.row) === TOP) return
  if (new Volumes(files).mount(at) < 0) return
  files.mkdir(ROOT_INO, `${at}/a`, MODE)
  files.symlink("/b", ROOT_INO, `${at}/b`)
}
