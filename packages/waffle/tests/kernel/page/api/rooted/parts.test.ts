/** What no call of a product shows, because the page would find it a little later by itself. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { Whence } from "../../../../../kernel/abi/wire.ts"
import { Folder } from "../../../../../kernel/page/own/rooted/folder.ts"
import { FileLocks, type LockOrder } from "../../../../../kernel/page/own/rooted/locks.ts"
import { OpenedFile, openIn } from "../../../../../kernel/page/own/rooted/opened.ts"
import { Session } from "../../../../../kernel/page/own/rooted/session.ts"
import { Links } from "../../../../../kernel/page/own/rooted/walk.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { LockKind, LockMode, OpenFlag } from "../../../core.ts"
import { errnoOf } from "../files/file-runtime.ts"
import { abortable, endAll, processes, start } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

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
test("whoever waits for a lock hears at once that nobody wants it, and the locks' process ends", async () => {
  const all = await start()
  const { filesystem, files, kernel } = all
  await filesystem.writeFile("/data", "0123456789")
  kernel.handles = files
  const before = processes(all)
  const session = new Session(files)
  const { saving, steps } = session
  // Every wake-up of the system is lost.
  const locks = new FileLocks(kernel, files, { watch: () => () => {} })
  const folder = await Folder.open(steps, "/", { links: Links.FOLLOWED, keepsName: false })
  const open = async (): Promise<OpenedFile> => {
    const how = { flags: FLAGS, mustBeNew: false, follow: true, empty: false }
    const { handle } = await openIn(folder, "data", how, await locks.process())
    return new OpenedFile(
      { steps, saving, imageBytes: () => new Uint8Array(), bringContents: async () => false },
      handle,
      "data",
      FLAGS,
      false,
    )
  }
  const [one, other] = await Promise.all([open(), open()])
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
  const unwanted = errnoOf(locks.change(other, order(never, signal)))
  await Bun.sleep(5)
  abort()
  expect(await unwanted).toBe(Errno.EINTR)

  const file = abortable()
  const closed = errnoOf(locks.change(other, order(file.signal)))
  await Bun.sleep(5)
  file.abort()
  expect(await closed).toBe(Errno.EBADF)

  const last = errnoOf(locks.change(other, order(never)))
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
      expect(typeof ended.mock.results[0]!.value).toBe("boolean")
    }
  } finally {
    ended?.mockRestore()
  }
  expect(processes(all)).toBe(before)
})
