/** Calls that change what names stand for. A folder that programs may only read refuses them all, in Linux's order. */
import { EEXIST, ENOENT, EROFS } from "../../abi/wire.ts"
import { type CombinedCalls, OpenFlag, OUTSIDE } from "../../core.ts"
import type { Paths } from "./paths.ts"

export function addChanges(calls: CombinedCalls, paths: Paths): void {
  const { files } = calls
  const missing = (errno: number, isLast: () => boolean): number =>
    errno === -ENOENT && isLast() ? -EROFS : errno
  const making = { follow: false, missing, found: () => -EEXIST } as const
  const changing = { ...making, found: () => -EROFS } as const

  const mkdir = calls.mkdir.bind(calls)
  calls.mkdir = (p, dirfd, path, mode) =>
    paths.through(p.home, path, (next) => mkdir(p, dirfd, next, mode), making)
  const symlink = calls.symlink.bind(calls)
  calls.symlink = (p, target, dirfd, path) =>
    paths.through(p.home, path, (next) => symlink(p, target, dirfd, next), making)
  const rmdir = calls.rmdir.bind(calls)
  calls.rmdir = (p, dirfd, path) =>
    paths.through(p.home, path, (next) => rmdir(p, dirfd, next), changing)
  const unlink = calls.unlink.bind(calls)
  calls.unlink = (p, dirfd, path) =>
    paths.through(p.home, path, (next) => unlink(p, dirfd, next), changing)
  const chmod = calls.chmod.bind(calls)
  calls.chmod = (p, dirfd, path, follow, mode) =>
    paths.through(p.home, path, (next) => chmod(p, dirfd, next, follow, mode), {
      follow,
      found: changing.found,
    })

  // One of the two paths leads there, and that is enough.
  const rename = calls.rename.bind(calls)
  calls.rename = (...asked) => refused(paths.leading(() => rename(...asked)))
  const link = calls.link.bind(calls)
  calls.link = (...asked) => refused(paths.leading(() => link(...asked)))

  // `utimes` and `truncate` open the file for themselves. Nobody else opens one so.
  const open = files.open.bind(files)
  files.open = (dir, path, flags, mode) => {
    if ((flags & OpenFlag.QUIET) === 0) return open(dir, path, flags, mode)
    return paths.through(files.self, path, (next) => open(dir, next, flags, mode), {
      follow: (flags & OpenFlag.NOFOLLOW) === 0,
      found: changing.found,
    })
  }
}
const refused = (result: number): number => (result === OUTSIDE ? -EROFS : result)
