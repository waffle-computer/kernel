import { expect, test } from "bun:test"
import { mkdirSync, renameSync } from "node:fs"
import { join } from "node:path"
import { Errno, TmpfsDriver, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import {
  MutationKind,
  ROOT_CALLER,
  type CallerContext,
  type FilesystemDriver,
  type InodeId,
  type PreparedMutation,
  type WatchBatch,
} from "../vfs/types.js"
import { EntryBoundRoots, type DriverRoots } from "../vfs/engine-helpers.js"
import type { VfsRootedFilesystem } from "../vfs/rooted.js"
import { replaceWholeFileIfMatches } from "../vfs/worker/conditional-write.js"
import { writeWholeFile } from "../vfs/worker/host-file-io.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { expectErrno } from "./support/driver-conformance.js"
import { makeHostScratch } from "./support/host-tree.js"
import { HOST_MOUNT, inHost, mountHost } from "./support/hostfs-harness.js"

/**
 * A root opened by path is bound to its entry: it ends once the entry, or one above it, is moved,
 * removed or replaced, and its watch then reports a terminal gap. These check that every such change
 * still ends the roots it should, and that other changes look at none.
 */

const dec = new TextDecoder()
const REPLACED: WatchBatch = { kind: "gap", reason: "replaced" }

/** A volume that records the names looked up in it, and can hold one answer back. */
class ProbedTmpfs extends TmpfsDriver {
  readonly names: string[] = []
  hold: { readonly name: string; readonly until: Promise<void>; reached(): void } | undefined

  override async lookup(caller: CallerContext, directory: InodeId, name: Uint8Array) {
    const text = dec.decode(name)
    this.names.push(text)
    const found = await super.lookup(caller, directory, name)
    const hold = this.hold
    if (hold?.name !== text) return found
    this.hold = undefined
    hold.reached()
    await hold.until
    return found
  }
}

async function mounted<D extends FilesystemDriver>(driver: D) {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  return { engine, driver, root: await engine.openRoot("/") }
}

/** The next batch of a watch, or undefined if nothing is there to read. */
function reader(root: VfsRootedFilesystem) {
  const batches = root.watch()[Symbol.asyncIterator]()
  let pending: Promise<IteratorResult<WatchBatch>> | undefined
  return async () => {
    pending ??= batches.next()
    const read = await Promise.race([pending, Bun.sleep(0)])
    if (read) pending = undefined
    return read || undefined
  }
}

async function expectEnded(root: VfsRootedFilesystem, next: ReturnType<typeof reader>) {
  let read = await next()
  while (read?.value?.kind === "changes") read = await next()
  expect(read).toEqual({ done: false, value: REPLACED })
  expect(await next()).toEqual({ done: true, value: undefined })
  await expectErrno(root.stat("."), Errno.ESTALE)
}

test("a change looks up only the roots whose path it could change", async () => {
  const { engine, driver, root } = await mounted(new ProbedTmpfs())
  await root.mkdir("tree")
  const opened: VfsRootedFilesystem[] = []
  for (let index = 0; index < 20; index++) {
    await root.mkdir(`tree/d${index}`)
    opened.push(await engine.openRoot(`/tree/d${index}`))
  }
  // Each root is looked at once after it opens.
  await root.mkdir("settled")
  driver.names.length = 0
  await root.mkdir("tree/new")
  await root.chmod("tree/d3", 0o700)
  await (await root.open("tree/d3/file", { access: "write", create: true })).close()
  await root.rename("tree/d3/file", "tree/d4/file")
  await root.unlink("tree/d4/file")
  // Walks look up the folders they cross: d3 for its mode and its file, d4 for the file.
  expect(new Set(driver.names.filter((name) => /^d\d/.test(name)))).toEqual(new Set(["d3", "d4"]))
  driver.names.length = 0
  await root.rename("tree/d7", "tree/moved")
  expect(new Set(driver.names.filter((name) => /^d\d/.test(name)))).toEqual(new Set(["d7"]))
  for (const [index, bound] of opened.entries()) {
    if (index === 7) await expectErrno(bound.stat("."), Errno.ESTALE)
    else expect((await bound.stat(".")).kind).toBe("directory")
  }
})

test("a refused write leaves no root to look up at the next change", async () => {
  const { engine, driver, root } = await mounted(new ProbedTmpfs())
  await root.mkdir("tree")
  for (let index = 0; index < 20; index++) {
    await root.mkdir(`tree/d${index}`)
    await engine.openRoot(`/tree/d${index}`)
  }
  const bytes = new TextEncoder().encode("new")
  await (await root.open("tree/file", { access: "write", create: true })).close()
  const refusals = [
    () =>
      expectErrno(
        writeWholeFile(engine, {
          id: 1,
          type: KernelRequestType.WRITE_FILE,
          path: "/tree/file",
          bytes,
          exclusive: true,
        }),
        Errno.EEXIST,
      ),
    () =>
      expectErrno(
        replaceWholeFileIfMatches(engine, "/tree/file", bytes, false, bytes, undefined, undefined),
        Errno.EAGAIN,
      ),
  ]
  for (const refuse of refusals) {
    await root.mkdir("settled")
    await root.rmdir("settled")
    await refuse()
    driver.names.length = 0
    await root.mkdir("unrelated")
    expect(driver.names.filter((name) => /^d\d/.test(name))).toEqual([])
    await root.rmdir("unrelated")
  }
})

test("a root leaves the index when it closes and when it ends", async () => {
  const index = new Map<FilesystemDriver, DriverRoots>()
  const engine = new VfsEngine({ entryBoundRoots: new EntryBoundRoots(index) })
  const driver = new TmpfsDriver()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  for (const name of ["kept", "closed", "ended"])
    await root.mkdir(`up/${name}`, { recursive: true })
  // The kept root shares `/up` with the others, so the volume's index outlives them.
  const kept = await engine.openRoot("/up/kept")
  const held = index.get(driver)!
  const ownEntries = Array.from(held.byEntry.keys())
  expect(ownEntries).toHaveLength(2)

  const closed = await engine.openRoot("/up/closed")
  await engine.openRoot("/up/ended")
  expect(held.open.size).toBe(3)
  await closed.close()
  expect(held.open.size).toBe(2)
  await root.rmdir("up/ended")
  expect(held.open.size).toBe(1)
  expect(held.suspects.size).toBe(0)
  expect(Array.from(held.byEntry.keys())).toEqual(ownEntries)
  expect(Array.from(held.byEntry.values(), (roots) => roots.size)).toEqual([1, 1])

  await kept.close()
  expect(index.size).toBe(0)
  await engine.openRoot("/up/closed")
  expect(index.size).toBe(1)
  await root.rmdir("up/closed")
  expect(index.size).toBe(0)
})

/** The root is `/up/w`, with `/up/other` and `/up/empty` beside it. */
const ENDINGS: Record<string, (root: VfsRootedFilesystem) => Promise<unknown>> = {
  "is moved": (root) => root.rename("up/w", "elsewhere"),
  "is moved away and back": async (root) => {
    await root.rename("up/w", "elsewhere")
    await root.rename("elsewhere", "up/w")
  },
  "is removed": (root) => root.rmdir("up/w"),
  "is removed and made again": async (root) => {
    await root.rmdir("up/w")
    await root.mkdir("up/w")
  },
  "is replaced by a rename": (root) => root.rename("up/other", "up/w"),
  "is exchanged as the source": (root) => root.rename("up/w", "up/other", { exchange: true }),
  "is exchanged as the target": (root) => root.rename("up/other", "up/w", { exchange: true }),
  "has its parent moved": (root) => root.rename("up", "down"),
  "has its parent exchanged": (root) => root.rename("side", "up", { exchange: true }),
  "goes with its tree": (root) => root.unlink("up", { recursive: true }),
}

for (const [title, change] of Object.entries(ENDINGS))
  test(`a root ends when its entry ${title}`, async () => {
    const { engine, root } = await mounted(new TmpfsDriver())
    await root.mkdir("up/w", { recursive: true })
    await root.mkdir("up/other")
    await root.mkdir("side/w", { recursive: true })
    const bound = await engine.openRoot("/up/w")
    const beside = await engine.openRoot("/side")
    const next = reader(bound)
    const nextBeside = title === "has its parent exchanged" ? undefined : reader(beside)
    // Past the one check every root gets after it opens.
    await root.mkdir("settled")
    expect(await next()).toBeUndefined()
    await change(root)
    await expectEnded(bound, next)
    if (nextBeside) {
      expect(await nextBeside()).toBeUndefined()
      expect((await beside.stat(".")).kind).toBe("directory")
    }
  })

test("a root whose entry moved while it was opening ends at the next change", async () => {
  const { engine, driver, root } = await mounted(new ProbedTmpfs())
  await root.mkdir("w")
  const walked = Promise.withResolvers<void>()
  const bound = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  // The walk looks the name up first, then binding the root does.
  driver.hold = {
    name: "w",
    until: Promise.resolve(),
    reached: () => {
      driver.hold = { name: "w", until: release.promise, reached: bound.resolve }
      walked.resolve()
    },
  }
  const opening = engine.openRoot("/w")
  await walked.promise
  await bound.promise
  await root.rename("w", "elsewhere")
  release.resolve()
  const opened = await opening
  const next = reader(opened)
  expect(await next()).toBeUndefined()
  await root.mkdir("unrelated")
  await expectEnded(opened, next)
})

/** A volume that can take changes back, as a disk does with ones it failed to save. */
class RollbackTmpfs extends TmpfsDriver {
  private readonly listeners = new Set<() => void>()

  onRollback(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async takeBack(change: PreparedMutation): Promise<void> {
    await this.apply(ROOT_CALLER, change)
    for (const listener of this.listeners) listener()
  }
}

test("a root ends at the next change after its volume took its entry back", async () => {
  const { engine, driver, root } = await mounted(new RollbackTmpfs())
  await root.mkdir("w")
  const bound = await engine.openRoot("/w")
  const next = reader(bound)
  await root.mkdir("settled")
  expect(await next()).toBeUndefined()
  await driver.takeBack({
    kind: MutationKind.RMDIR,
    parent: driver.rootInode,
    name: new TextEncoder().encode("w"),
  })
  expect(await next()).toBeUndefined()
  await root.mkdir("later")
  await expectEnded(bound, next)
})

test("a root ends when a publish removed its entry and then failed", async () => {
  const { engine, root } = await mounted(new TmpfsDriver())
  await root.mkdir("w")
  const bound = await engine.openRoot("/w")
  const next = reader(bound)
  await root.mkdir("settled")
  const failed = engine.runRootedPublish(
    root,
    "w",
    { followFinalSymlink: false },
    async ({ driver, parent, leaf }) => {
      await driver.apply(ROOT_CALLER, { kind: MutationKind.RMDIR, parent: parent.ino, name: leaf })
      throw new VfsErrnoError(Errno.EIO, "the commit failed")
    },
  )
  await expectErrno(failed, Errno.EIO)
  expect(await next()).toBeUndefined()
  await root.mkdir("later")
  await expectEnded(bound, next)
})

test.skipIf(process.platform !== "linux")(
  "a root ends at the next change after another process moved its host directory",
  async () => {
    const scratch = makeHostScratch()
    mkdirSync(join(scratch.path, "w"))
    const host = await mountHost(scratch.path)
    try {
      const root = await host.engine.openRoot(HOST_MOUNT)
      const bound = await host.engine.openRoot(inHost("w"))
      const next = reader(bound)
      await root.mkdir("settled")
      expect(await next()).toBeUndefined()
      renameSync(join(scratch.path, "w"), join(scratch.path, "elsewhere"))
      await root.mkdir("later")
      await expectEnded(bound, next)
      await root.close()
    } finally {
      await host.close()
      scratch.remove()
    }
  },
)
