/** Writes of the page that have to wait, and what the tree looks like when they get their turn. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { Runtime } from "../../../runtime.ts"
import { FT_SYMLINK } from "../../../kernel/abi/wire.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import { LockKeeper } from "../../kernel/lock-keeper.ts"
import { makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import type { Beside, Someone } from "../../kernel/page/beside.ts"
import { Errno } from "../../../vfs/errno.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

/** No Worker of the test has this number. */
const RIVAL = 7
/** The page asks for the lock again and again in this time. */
const SOME_MS = 20
const encoder = new TextEncoder()

interface Scene {
  readonly runtime: Runtime
  /** A program in another Worker, which gets on while the page waits. */
  readonly rival: Someone
  /** Looks at everything. */
  readonly root: Beside["root"]
  /** Starts `write` while the rival has the lock, and does `change` the moment that it gives it back. */
  during(change: () => void, write: () => Promise<unknown>): Promise<unknown>
}
const open: Runtime[] = []
afterEach(async () => {
  for (const runtime of open.splice(0)) await runtime.dispose()
})

async function scene(): Promise<Scene> {
  const { runtime, beside } = makeRuntime({})
  open.push(runtime)
  await runtime.filesystem.ready()
  const lock = new LockKeeper(beside.world.kernel, RIVAL)
  const { root, user: rival } = beside
  // `/tmp` is for everybody, but nobody follows the link of another user in it.
  root.give("/tmp", { uid: USER, gid: USER })
  return {
    runtime,
    rival,
    root,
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
const isLink = (root: Beside["root"], path: string): boolean =>
  root.look(path, false).type === FT_SYMLINK
const textOf = ({ filesystem }: Runtime, path: string): Promise<string | undefined> =>
  filesystem.readText(path)

test("a write follows the link that is there when it gets its turn", async () => {
  const { runtime, rival, root, during } = await scene()
  const { filesystem } = runtime
  await filesystem.writeFile("/tmp/one", "one")
  await filesystem.writeFile("/tmp/two", "two")
  expect(rival.symlink("one", "/tmp/link")).toBe(0)
  await during(
    () => {
      expect(rival.unlink("/tmp/link")).toBe(0)
      expect(rival.symlink("two", "/tmp/link")).toBe(0)
    },
    () => filesystem.writeFile("/tmp/link", "new"),
  )
  expect(await textOf(runtime, "/tmp/one")).toBe("one")
  expect(await textOf(runtime, "/tmp/two")).toBe("new")
  expect(isLink(root, "/tmp/link")).toBe(true)
})

test("a write goes to the directory that has the name when it gets its turn", async () => {
  const { runtime, rival, during } = await scene()
  const { filesystem } = runtime
  await filesystem.mkdirp("/tmp/dir")
  await filesystem.writeFile("/tmp/dir/file", "old")
  await during(
    () => {
      expect(rival.rename("/tmp/dir", "/tmp/before")).toBe(0)
      expect(rival.mkdir("/tmp/dir")).toBe(0)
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
    () => expect(rival.rmdir("/tmp/dir")).toBe(0),
    () => filesystem.writeFile("/tmp/dir/file", "new"),
  )
  expect(await textOf(runtime, "/tmp/dir/file")).toBe("new")
})

test("a write through a link to nothing makes the file that it names, and the link stays", async () => {
  const { runtime, rival, root } = await scene()
  expect(rival.symlink("/tmp/made", "/tmp/link")).toBe(0)
  await runtime.filesystem.writeFile("/tmp/link", "new")
  expect(await textOf(runtime, "/tmp/made")).toBe("new")
  expect(isLink(root, "/tmp/link")).toBe(true)
})

test("a write to a directory is refused, whatever name it has", async () => {
  const { runtime, rival } = await scene()
  const { filesystem } = runtime
  await filesystem.mkdirp("/tmp/dir")
  await filesystem.writeFile("/tmp/file", "old")
  expect(rival.symlink("/tmp/dir", "/tmp/link")).toBe(0)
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
      expect(rival.write("/tmp/file", encoder.encode("OLD"))).toBe(3)
    },
    () => filesystem.writeFile("/tmp/file", "second", { ifContent }),
  )
  await expect(late).rejects.toMatchObject({ errno: Errno.EAGAIN })
  expect(await textOf(runtime, "/tmp/file")).toBe("OLD")
})

test("a write with a condition does not go through a link, old or new", async () => {
  const { runtime, rival, root, during } = await scene()
  const { filesystem } = runtime
  const ifContent = encoder.encode("old")
  await filesystem.writeFile("/tmp/real", "old")
  expect(rival.symlink("real", "/tmp/link")).toBe(0)
  const through = filesystem.writeFile("/tmp/link", "new", { ifContent })
  await expect(through).rejects.toMatchObject({ errno: Errno.EAGAIN })
  await filesystem.writeFile("/tmp/file", "old")
  const late = during(
    () => {
      expect(rival.rename("/tmp/file", "/tmp/moved")).toBe(0)
      expect(rival.symlink("moved", "/tmp/file")).toBe(0)
    },
    () => filesystem.writeFile("/tmp/file", "new", { ifContent }),
  )
  await expect(late).rejects.toMatchObject({ errno: Errno.EAGAIN })
  expect(await textOf(runtime, "/tmp/real")).toBe("old")
  expect(await textOf(runtime, "/tmp/moved")).toBe("old")
  expect(isLink(root, "/tmp/file")).toBe(true)
})

test("a new file is refused when a link took its name meanwhile", async () => {
  const { runtime, rival, root, during } = await scene()
  const late = during(
    () => expect(rival.symlink("/tmp/never", "/tmp/file")).toBe(0),
    () => runtime.filesystem.writeFile("/tmp/file", "new", { exclusive: true }),
  )
  await expect(late).rejects.toMatchObject({ errno: Errno.EEXIST })
  expect(isLink(root, "/tmp/file")).toBe(true)
  expect(root.isThere("/tmp/never")).toBe(false)
})
