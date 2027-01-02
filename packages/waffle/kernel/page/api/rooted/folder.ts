/** `RootedFilesystem`, as the page hands it out. */
import { OpenFlag, type Stat as StoreStat } from "../../../tables/files.ts"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { Folder } from "../../own/rooted/folder.ts"
import { OpenedFile, openIn } from "../../own/rooted/opened.ts"
import { Listing, Revision } from "../../own/rooted/reading.ts"
import { Removal } from "../../own/rooted/removal.ts"
import { createPending, type FillParts, fillPending } from "../../own/rooted/pending.ts"
import type { Session } from "../../own/rooted/session.ts"
import type { DirectoryEntry, RootedFilesystem } from "../../types/rooted.ts"
import { notBuilt, notBuiltLater, refuse } from "../not-built.ts"
import {
  bytesOf,
  directoryMode,
  modeOf,
  openOrder,
  pageEntries,
  pathOf,
  readLimit,
  versionOf,
  wrong,
} from "./input.ts"
import { identityOf, mustLast, pendingOrder } from "./pending-input.ts"
import { type OpenParts, openFileOf, readerOf } from "./open-file.ts"
import { type PublishingParts, publishingOf, reconciled } from "./publishing.ts"
import { kindOf, pathStat, syncResult } from "./views.ts"

/** What the folders of one runtime share. */
export interface Shared extends PublishingParts, OpenParts, FillParts {
  /** See `Started`. */
  readonly tellWatchers: () => Promise<void>
  /** Whose folder is whose. */
  readonly folders: WeakMap<RootedFilesystem, Folder>
  /** Whether only `fillPending` can bring its contents. */
  readonly isPending: (stat: StoreStat) => boolean
}

const isStale = (error: unknown): boolean => isVfsErrnoError(error) && error.errno === Errno.ESTALE

type WholeFile = Awaited<ReturnType<RootedFilesystem["readFile"]>>
/** Once more when the file changed while it was read. */
async function readWhole(
  shared: Shared,
  folder: Folder,
  path: string,
  most: number,
): Promise<WholeFile> {
  try {
    return await readOnce(shared, folder, path, most)
  } catch (error) {
    if (!isStale(error)) throw error
    return readOnce(shared, folder, path, most)
  }
}
async function readOnce(
  shared: Shared,
  folder: Folder,
  path: string,
  most: number,
): Promise<WholeFile> {
  const revision = await Revision.open(shared, folder, path)
  try {
    const { size, version } = revision
    if (size > most) throw new VfsErrnoError(Errno.ERANGE, `The file has more than ${most} bytes`)
    const bytes = new Uint8Array(size)
    await revision.read(bytes, 0n)
    return { bytes, version }
  } finally {
    await revision.close()
  }
}

async function* pagesOf(
  session: Session,
  folder: Folder,
  path: string,
  most: number,
): AsyncGenerator<readonly DirectoryEntry[]> {
  const listing = await session.call(async () => session.keep(await Listing.open(folder, path)))
  const next = (): ReturnType<Listing["next"]> =>
    session.call(() => {
      folder.mustBeOpen()
      return listing.next(most)
    })
  try {
    for (let page = await next(); page.length > 0; page = await next())
      yield page.map(({ name, ino, type }) => ({
        name: bytesOf(name),
        ino: BigInt(ino),
        kind: kindOf(type),
      }))
  } finally {
    await session.close(listing)
  }
}

export function rootedFilesystem(shared: Shared, folder: Folder): RootedFilesystem {
  const { session, folders } = shared
  const { volume } = folder
  const call = <T>(work: () => Promise<T>): Promise<T> => session.call(work)
  session.keep(folder)

  const linkFrom: RootedFilesystem["linkFrom"] = (source, existing, destination) =>
    call(async () => {
      const from = folders.get(source)
      if (!from) throw new VfsErrnoError(Errno.EBADF, "Not a folder of this runtime")
      await folder.link(from, pathOf(existing), pathOf(destination))
    })
  const rooted: RootedFilesystem = {
    volume: String(volume),
    stat: (path, { follow = true } = {}) =>
      call(async () => {
        const found = await folder.find(pathOf(path), follow)
        return { ...pathStat(found), ...(shared.isPending(found.stat) && { pending: true }) }
      }),
    readFile: (path, { maxBytes } = {}) =>
      call(async () => readWhole(shared, folder, pathOf(path), readLimit(maxBytes))),
    mkdir: (path, { mode, recursive = false } = {}) =>
      call(async () => {
        const [name, bits] = [pathOf(path), directoryMode(mode)]
        await (recursive ? folder.makeDirs(name, bits) : folder.makeDir(name, bits))
      }),
    link: (existing, destination) => linkFrom(rooted, existing, destination),
    linkFrom,
    symlink: (target, destination) =>
      call(async () => folder.makeLink(pathOf(target), pathOf(destination))),
    readlink: (path) => call(async () => bytesOf(await folder.readLink(pathOf(path)))),
    chmod: (path, mode, { ifVersion } = {}) =>
      call(async () => folder.chmod(pathOf(path), modeOf(mode), ifVersion && versionOf(ifVersion))),
    setTimes: (path, { atimeNs, mtimeNs }, { follow = true } = {}) =>
      call(async () => folder.setTimes(pathOf(path), follow, atimeNs, mtimeNs)),
    rename: (from, to, options = {}) =>
      call(async () => {
        refuse(options, ["exchange"])
        const { ifVersion, noReplace } = options
        await folder.rename(
          pathOf(from),
          pathOf(to),
          noReplace === true,
          ifVersion === undefined ? undefined : versionOf(ifVersion),
        )
      }),
    unlink: (path, { ifVersion, recursive = false } = {}) =>
      call(async () => {
        if (!recursive) return folder.unlink(pathOf(path), ifVersion && versionOf(ifVersion))
        if (ifVersion) throw new VfsErrnoError(Errno.EINVAL, "A tree has no version")
        return new Removal(folder, pathOf(path)).run()
      }),
    rmdir: (path) => call(async () => folder.removeDir(pathOf(path))),
    readdir: (path, options) => {
      const most = pageEntries(options?.pageEntries)
      const name = pathOf(path)
      return { [Symbol.asyncIterator]: () => pagesOf(session, folder, name, most) }
    },
    watch: notBuilt("RootedFilesystem.watch"),
    sync: () =>
      call(async () => {
        folder.mustBeOpen()
        try {
          return syncResult(volume, await session.saving.all())
        } finally {
          await shared.tellWatchers()
        }
      }),
    close: () => session.close(folder),

    open: (path, options) =>
      call(async () => {
        const order = openOrder(options)
        const name = pathOf(path)
        const { handle } = await openIn(folder, name, order, await shared.locks.process())
        const isSaved = options.sync === true && session.saving.keeps(volume)
        const file = new OpenedFile(shared, handle, name, order.flags, isSaved)
        try {
          if ((order.flags & OpenFlag.PATH) === 0) await file.mustHaveContents()
        } catch (error) {
          await file.close()
          throw error
        }
        return openFileOf(shared, file, volume)
      }),
    openRevision: (path) =>
      call(async () => readerOf(session, await Revision.open(shared, folder, pathOf(path)))),
    createPending: (path, options) =>
      call(async () => createPending(folder, pathOf(path), pendingOrder(options))),
    fillPending: (file, given, { durability }) =>
      call(async () => {
        const seen = identityOf(file)
        const stage = shared.stages.get(given)
        if (!stage) throw wrong("Not a stage of this runtime")
        const isDurable = mustLast(durability)
        await stage.during(() => fillPending(shared, folder, seen, stage, isDurable))
        // It is used up.
        await session.close(stage)
      }),
    replaceContent: notBuiltLater("RootedFilesystem.replaceContent"),
    ...publishingOf(shared, folder),
    reconcile: (operation) => call(() => reconciled(shared, volume, operation)),
  }
  folders.set(rooted, folder)
  return rooted
}
