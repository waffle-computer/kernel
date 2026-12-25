/** Writes of the page that have to wait, and what the tree looks like when they get their turn. */
import { afterEach, expect, test } from "bun:test"
import type { Runtime } from "../../../runtime.ts"
import {
  Files,
  type KernelLayout,
  newStat,
  OpenFlag,
  ROOT_INO,
  StoreErrno,
  FileType,
  USER,
} from "../../kernel/core.ts"
import { LockKeeper } from "../../kernel/lock-keeper.ts"
import { makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import { Errno } from "../../../vfs/errno.ts"

/** No Worker of the test has this number. */
const RIVAL = 7
/** The page asks for the lock again and again in this time. */
const SOME_MS = 20
const encoder = new TextEncoder()

interface Scene {
  readonly runtime: Runtime
  /** A program in another Worker, which gets on while the page waits. */
  readonly rival: Files
  /** Starts `write` while the rival has the lock, and does `change` the moment that it gives it back. */
  during(change: () => void, write: () => Promise<unknown>): Promise<unknown>
}
const open: Runtime[] = []
afterEach(async () => {
  for (const runtime of open.splice(0)) await runtime.dispose()
})

async function scene(): Promise<Scene> {
  const place = Promise.withResolvers<{ memory: SharedArrayBuffer; at: KernelLayout }>()
  const { runtime } = makeRuntime({}, {}, async (memory, at) => place.resolve({ memory, at }))
  open.push(runtime)
  await runtime.filesystem.ready()
  const { memory, at } = await place.promise
  const lock = new LockKeeper({ memory, at }, RIVAL)
  const rival = new Files(memory, at, RIVAL + 1)
  // `/tmp` is for everybody, but nobody follows the link of another user in it.
  rival.giveDir("/tmp")
  rival.actFor(USER, USER)
  return {
    runtime,
    rival,
    async during(change, write) {
      while (!lock.tryTake()) await Bun.sleep(0)
      let isOver = false
      const writing = write().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      void writing.then(() => (isOver = true))
      await Bun.sleep(SOME_MS)
      lock.drop()
      // It has to have found the lock taken, or this shows nothing.
      expect(isOver).toBe(false)
      change()
      const ended = await writing
      if ("error" in ended) throw ended.error
      return ended.value
    },
  }
}
const isLink = (files: Files, path: string): boolean => {
  const stat = newStat()
  return files.stat(ROOT_INO, path, false, stat) === 0 && stat.type === FileType.LINK
}
const textOf = ({ filesystem }: Runtime, path: string): Promise<string | undefined> =>
  filesystem.readText(path)

test("a write follows the link that is there when it gets its turn", async () => {
  const { runtime, rival, during } = await scene()
  const { filesystem } = runtime
  await filesystem.writeFile("/tmp/one", "one")
  await filesystem.writeFile("/tmp/two", "two")
  expect(rival.symlink("one", ROOT_INO, "/tmp/link")).toBe(0)
  await during(
    () => {
      expect(rival.unlink(ROOT_INO, "/tmp/link")).toBe(0)
      expect(rival.symlink("two", ROOT_INO, "/tmp/link")).toBe(0)
    },
    () => filesystem.writeFile("/tmp/link", "new"),
  )
  expect(await textOf(runtime, "/tmp/one")).toBe("one")
  expect(await textOf(runtime, "/tmp/two")).toBe("new")
  expect(isLink(rival, "/tmp/link")).toBe(true)
})

test("a write goes to the directory that has the name when it gets its turn", async () => {
  const { runtime, rival, during } = await scene()
  const { filesystem } = runtime
  await filesystem.mkdirp("/tmp/dir")
  await filesystem.writeFile("/tmp/dir/file", "old")
  await during(
    () => {
      expect(rival.rename(ROOT_INO, "/tmp/dir", ROOT_INO, "/tmp/before")).toBe(0)
      expect(rival.mkdir(ROOT_INO, "/tmp/dir", 0o755)).toBe(0)
    },
    () => filesystem.writeFile("/tmp/dir/file", "new"),
  )
  expect(await textOf(runtime, "/tmp/before/file")).toBe("old")
  expect(await textOf(runtime, "/tmp/dir/file")).toBe("new")
})

test("a write whose directory went away meanwhile makes it again", async () => {
  const { runtime, rival, during } = await scene()
  const { filesystem } = runtime
  await filesystem.mkdirp("/tmp/dir")
  await during(
    () => expect(rival.rmdir(ROOT_INO, "/tmp/dir")).toBe(0),
    () => filesystem.writeFile("/tmp/dir/file", "new"),
  )
  expect(await textOf(runtime, "/tmp/dir/file")).toBe("new")
})

test("a write through a link to nothing makes the file that it names, and the link stays", async () => {
  const { runtime, rival } = await scene()
  expect(rival.symlink("/tmp/made", ROOT_INO, "/tmp/link")).toBe(0)
  await runtime.filesystem.writeFile("/tmp/link", "new")
  expect(await textOf(runtime, "/tmp/made")).toBe("new")
  expect(isLink(rival, "/tmp/link")).toBe(true)
})

test("a write to a directory is refused, whatever name it has", async () => {
  const { runtime, rival } = await scene()
  const { filesystem } = runtime
  await filesystem.mkdirp("/tmp/dir")
  await filesystem.writeFile("/tmp/file", "old")
  expect(rival.symlink("/tmp/dir", ROOT_INO, "/tmp/link")).toBe(0)
  for (const path of ["/tmp/dir", "/tmp/link", "/", "/tmp/."])
    await expect(filesystem.writeFile(path, "new")).rejects.toMatchObject({ errno: Errno.EISDIR })
  // Main says EISDIR here, and Linux too when it may create the file.
  await expect(filesystem.writeFile("/tmp/file/", "new")).rejects.toMatchObject({
    errno: Errno.EISDIR,
  })
  expect(await textOf(runtime, "/tmp/file")).toBe("old")
})

test("a write with a condition compares when it gets its turn", async () => {
  const { runtime, rival, during } = await scene()
  const { filesystem } = runtime
  const ifContent = encoder.encode("old")
  await filesystem.writeFile("/tmp/file", "old")
  await during(
    () => {},
    () => filesystem.writeFile("/tmp/file", "first", { ifContent }),
  )
  expect(await textOf(runtime, "/tmp/file")).toBe("first")
  await filesystem.writeFile("/tmp/file", "old")
  const late = during(
    () => {
      const handle = rival.open(ROOT_INO, "/tmp/file", OpenFlag.WRITE, 0)
      expect(rival.write(handle, encoder.encode("OLD"), 0)).toBe(3)
      rival.close(handle)
    },
    () => filesystem.writeFile("/tmp/file", "second", { ifContent }),
  )
  await expect(late).rejects.toMatchObject({ errno: Errno.EAGAIN })
  expect(await textOf(runtime, "/tmp/file")).toBe("OLD")
})

test("a write with a condition does not go through a link, old or new", async () => {
  const { runtime, rival, during } = await scene()
  const { filesystem } = runtime
  const ifContent = encoder.encode("old")
  await filesystem.writeFile("/tmp/real", "old")
  expect(rival.symlink("real", ROOT_INO, "/tmp/link")).toBe(0)
  const through = filesystem.writeFile("/tmp/link", "new", { ifContent })
  await expect(through).rejects.toMatchObject({ errno: Errno.EAGAIN })
  await filesystem.writeFile("/tmp/file", "old")
  const late = during(
    () => {
      expect(rival.rename(ROOT_INO, "/tmp/file", ROOT_INO, "/tmp/moved")).toBe(0)
      expect(rival.symlink("moved", ROOT_INO, "/tmp/file")).toBe(0)
    },
    () => filesystem.writeFile("/tmp/file", "new", { ifContent }),
  )
  await expect(late).rejects.toMatchObject({ errno: Errno.EAGAIN })
  expect(await textOf(runtime, "/tmp/real")).toBe("old")
  expect(await textOf(runtime, "/tmp/moved")).toBe("old")
  expect(isLink(rival, "/tmp/file")).toBe(true)
})

test("a new file is refused when a link took its name meanwhile", async () => {
  const { runtime, rival, during } = await scene()
  const late = during(
    () => expect(rival.symlink("/tmp/never", ROOT_INO, "/tmp/file")).toBe(0),
    () => runtime.filesystem.writeFile("/tmp/file", "new", { exclusive: true }),
  )
  await expect(late).rejects.toMatchObject({ errno: Errno.EEXIST })
  expect(isLink(rival, "/tmp/file")).toBe(true)
  expect(rival.stat(ROOT_INO, "/tmp/never", true, newStat())).toBe(-StoreErrno.NOENT)
})
