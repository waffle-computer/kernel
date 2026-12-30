/** What no call of a product shows, because the page would find it a little later by itself. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { Whence } from "../../../../../kernel/abi/wire.ts"
import { Folder } from "../../../../../kernel/page/own/rooted/folder.ts"
import { FileLocks, type LockOrder } from "../../../../../kernel/page/own/rooted/locks.ts"
import { OpenedFile, openIn } from "../../../../../kernel/page/own/rooted/opened.ts"
import { Session } from "../../../../../kernel/page/own/rooted/session.ts"
import { Links } from "../../../../../kernel/page/own/rooted/walk.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { LockKind, LockMode } from "../../../../../kernel/tables/file-locks.ts"
import { OpenFlag } from "../../../../../kernel/tables/files.ts"
import { Core } from "../../../core/builds.ts"
import { abortable, endAll, processes, start } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

const selected = await chooseForFile(afterAll)

afterEach(endAll)

const FLAGS = OpenFlag.READ | OpenFlag.WRITE

test("the end waits for what somebody closes just now", async () => {
  const { files } = await start()
  const session = new Session(files)
  const { promise, resolve } = Promise.withResolvers<void>()
  let isClosed = false
  const close = async (): Promise<void> => {
    await promise
    isClosed = true
  }
  const closing = session.close(session.keep({ close }))
  setTimeout(resolve, 5)
  await session.end()
  expect(isClosed).toBe(true)
  await closing
})

function lockError(work: Promise<void>) {
  return work.catch((error: unknown) => {
    if (!(error instanceof VfsErrnoError)) throw error
    return error.errno
  })
}

test("whoever waits for a lock hears at once that nobody wants it, and the locks' process ends", async () => {
  const all = await start()
  const { filesystem, files, kernel } = all
  expect(all.core !== undefined).toBe(selected !== Core.TYPESCRIPT)
  await filesystem.writeFile("/data", "0123456789")
  kernel.handles = files
  const before = processes(all)
  const session = new Session(files)
  const { saving, steps } = session
  // Every wake-up of the system is lost.
  const locks = new FileLocks(kernel, files, { watch: () => () => {} })
  const folder = await Folder.open(steps, "/", { links: Links.FOLLOWED, keepsName: false })
  const open = async () => {
    const slot = await locks.process()
    const how = { flags: FLAGS, mustBeNew: false, follow: true, empty: false }
    const { handle } = await openIn(folder, "data", how, slot)
    const file = new OpenedFile(
      { steps, saving, imageBytes: () => new Uint8Array(), bringContents: async () => false },
      handle,
      "data",
      FLAGS,
      false,
    )
    return { slot, file }
  }
  const [{ slot, file: one }, { slot: second, file: other }] = await Promise.all([open(), open()])
  expect(second).toBe(slot)
  if (all.core) expect(slot).toBeGreaterThanOrEqual(0)
  const order = (closed: AbortSignal, signal?: AbortSignal): LockOrder => ({
    kind: LockKind.FLOCK,
    mode: LockMode.WRITE,
    whence: Whence.SET,
    start: 0n,
    length: 0n,
    mayWait: true,
    closed,
    ...(signal && { signal }),
  })
  const never = new AbortController().signal
  await locks.change(one, order(never))
  expect(processes(all)).toBe(before + 1)

  const { signal, abort } = abortable()
  const unwanted = lockError(locks.change(other, order(never, signal)))
  await Bun.sleep(5)
  abort()
  expect(await unwanted).toBe(Errno.EINTR)

  const file = abortable()
  const closed = lockError(locks.change(other, order(file.signal)))
  await Bun.sleep(5)
  file.abort()
  expect(await closed).toBe(Errno.EBADF)

  const last = lockError(locks.change(other, order(never)))
  await Bun.sleep(5)
  locks.interrupt()
  expect(await last).toBe(Errno.EINTR)
  await Promise.all([one.close(), other.close(), folder.close()])
  await session.end()
  // A second kernel with no page core would silently end this process in TypeScript.
  const ended = all.core && spyOn(all.core.needed, "end")
  try {
    await locks.stop()
    if (ended) {
      expect(ended).toHaveBeenCalledTimes(1)
      expect(ended).toHaveBeenCalledWith(slot, 0)
      expect(ended.mock.results[0]!.value).toBe(false)
    }
  } finally {
    ended?.mockRestore()
  }
  expect(processes(all)).toBe(before)
})
