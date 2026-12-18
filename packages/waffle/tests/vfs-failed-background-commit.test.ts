import { afterEach, describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { memoryDisks } from "../testing/memory-disks.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { DISKFS_OPFS_META } from "../vfs/diskfs/opfs-layout.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import type { RootedFilesystem } from "../vfs/public/types.js"
import { PageLifecycle, PageSignal } from "../vfs/ownership/page-lifecycle.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { catalogMountHarness, diskMount, rejection } from "./fixtures/catalog-mount-harness.js"
import { DrivenPage } from "./fixtures/driven-page.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

/**
 * A background commit that finds storage full has no caller to tell. Its writes stay readable and
 * in memory, every step that promises they are saved fails with `ENOSPC` until a commit lands, and
 * disposal is the last of those steps.
 */

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

const LIMIT_MS = 5_000
/** How long after a change the kernel commits it in the background. */
const BACKGROUND_COMMIT_MS = 40
const FULL = "storage is full"
const ENOSPC = { errno: Errno.ENOSPC, message: FULL }
/** What a disposal hears of `workspace`, whose writes it could not save. */
const unsaved = (workspace: string) => ({ ...ENOSPC, message: `Workspace ${workspace}: ${FULL}` })
const OK = "ok"
const OLD = "durable"
const NEW = "acknowledged"
const enc = new TextEncoder()
const dec = new TextDecoder()

/** Storage under the volume at `/mnt` that can run out of space. */
interface Storage {
  readonly filesystem: SharedFilesystem
  readonly page: DrivenPage
  readonly workspace: string
  readonly mount: string
  /** Refuse every block write from now on. Resolves once one was refused since the call. */
  fill(): Promise<void>
  /** Take writes again. Resolves once a commit has landed. */
  free(): Promise<void>
  /** What another owner reads from `/mnt/<name>` once this one is gone. */
  reread(name: string): Promise<string>
}

interface OpfsStorage extends Storage {
  readonly browser: FakeBrowserStorage
  /** Whether this page still holds the workspace lock. */
  locked(): boolean
}

/** Refuses block writes while full, and says when it refused one. */
class Space {
  private refused: PromiseWithResolvers<void> | undefined
  private landed = Promise.withResolvers<void>()

  fill(): Promise<void> {
    this.refused = Promise.withResolvers()
    return this.refused.promise
  }

  free(): Promise<void> {
    this.refused = undefined
    this.landed = Promise.withResolvers()
    return this.landed.promise
  }

  land(): void {
    this.landed.resolve()
  }

  take(full: () => Error): void {
    if (!this.refused) return
    this.refused.resolve()
    throw full()
  }
}

class FillableDisk extends FaultingMemoryDisk {
  constructor(private readonly space: Space) {
    super()
  }

  override async writeBatch(...args: Parameters<FaultingMemoryDisk["writeBatch"]>) {
    this.space.take(() => new VfsErrnoError(Errno.ENOSPC, FULL))
    return super.writeBatch(...args)
  }

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    await super.publishRoot(...args)
    this.space.land()
  }
}

async function mounted(
  space: Space,
  workspace: string,
  Kernel: ReturnType<typeof kernelWorkerClass>,
  reread: Storage["reread"],
  boot: "memory" | "opfs" = "memory",
): Promise<Storage> {
  const page = new DrivenPage()
  const filesystem = new SharedFilesystem(
    {
      storage: boot,
      name: "boot",
      opfsIo: testOpfsWorker,
      worker: () => new Kernel() as unknown as Worker,
      workspaceOwnership: { park: "hidden" },
    },
    undefined,
    undefined,
    false,
    new PageLifecycle(page),
  )
  cleanup.push(() => filesystem.dispose())
  await filesystem.ready()
  const { id } = await filesystem.mounts.mount(diskMount(workspace))
  const fill = () => space.fill()
  const free = () => space.free()
  return { filesystem, page, workspace, mount: id, fill, free, reread }
}

async function memoryStorage(): Promise<Storage> {
  const space = new Space()
  const disk = new FillableDisk(space)
  const host = { ...memoryDisks(), openDisk: async () => ({ disk, close: async () => {} }) }
  return mounted(space, "full", kernelWorkerClass({ host }), async (name) => {
    const image = disk.cloneAfterCrash()
    const next = {
      ...memoryDisks(),
      openDisk: async () => ({ disk: image, close: async () => {} }),
    }
    const { filesystem } = await mounted(
      new Space(),
      "full",
      kernelWorkerClass({ host: next }),
      reread,
    )
    return dec.decode(await filesystem.readFile(`/mnt/${name}`))
  })
}

const reread = async () => Promise.reject(new Error("Already reread"))

/** Only a page whose root is on OPFS too parks when it hides. */
async function opfsStorage(boot: "memory" | "opfs" = "memory"): Promise<OpfsStorage> {
  const space = new Space()
  const browser = withBrowserStorage()
  const { id } = await createBrowserWorkspacesApi().create({ name: "full" })
  browser.hooks.write = (name) => {
    if (name === DISKFS_OPFS_META) return
    space.take(() => new DOMException(FULL, "QuotaExceededError"))
  }
  browser.hooks.flush = (name) => {
    if (name === DISKFS_OPFS_META) space.land()
  }
  const reopened = async (name: string) => {
    const next = await createBrowserWorkspacesApi().open(id, { writable: false })
    cleanup.push(() => next.close())
    return dec.decode((await next.filesystem.readFile(name)).bytes)
  }
  const storage = await mounted(space, id, kernelWorkerClass(), reopened, boot)
  return { ...storage, browser, locked: () => isLocked(browser, id) }
}

const isLocked = ({ locks }: FakeBrowserStorage, workspace: string) =>
  locks.held(workspaceLockName(workspace))

/** Within a limit: a step that never answers fails the test. */
function limited<T>(step: Promise<T>): Promise<T> {
  const late = Bun.sleep(LIMIT_MS).then(() => Promise.reject(new Error("timed out")))
  return Promise.race([step, late])
}

const told = (step: Promise<unknown>) =>
  limited(
    step.then(
      () => OK,
      ({ errno, message }: VfsErrnoError) => ({ errno, message }),
    ),
  )

async function write(root: RootedFilesystem, name: string, text: string): Promise<void> {
  const file = await root.open(name, { access: "readwrite", create: true, truncate: true })
  await file.write(enc.encode(text))
  await file.close()
}

const read = async (root: RootedFilesystem, name: string) =>
  dec.decode((await root.readFile(name)).bytes)

/** `a.txt` was saved, then replaced and closed, and the background commit of that found no space. */
async function failedCommit(open: () => Promise<Storage>) {
  const storage = await open()
  const root = await storage.filesystem.root("/mnt")
  await write(root, "a.txt", OLD)
  await root.sync()
  const refused = storage.fill()
  await write(root, "a.txt", NEW)
  await limited(refused)
  return { ...storage, root }
}

for (const [name, open] of [
  ["OPFS over its quota", opfsStorage],
  ["a full in-memory disk", memoryStorage],
] as const)
  describe(`a background commit on ${name}`, () => {
    test("keeps the writes readable, and every sync fails until one lands", async () => {
      const { filesystem, root, free, reread } = await failedCommit(open)
      expect(await told(root.sync())).toEqual(ENOSPC)
      expect(await read(root, "a.txt")).toBe(NEW)
      expect(await told(filesystem.sync())).toEqual(ENOSPC)
      expect(await told(root.sync())).toEqual(ENOSPC)
      void free()
      expect(await told(root.sync())).toBe(OK)
      expect(await read(root, "a.txt")).toBe(NEW)
      await root.close()
      expect(await told(filesystem.dispose())).toBe(OK)
      expect(await reread("a.txt")).toBe(NEW)
    })

    test("is tried again without any call, once space is back", async () => {
      const { filesystem, free, reread } = await failedCommit(open)
      // Nothing asks for a sync until this commit has landed.
      expect(await told(free())).toBe(OK)
      expect(await told(filesystem.dispose())).toBe(OK)
      expect(await reread("a.txt")).toBe(NEW)
    })

    test(
      "is tried again after an attempt without any call failed too",
      async () => {
        const storage = await failedCommit(open)
        await refusedAgain(storage, 1)
        expect(await told(storage.free())).toBe(OK)
        expect(await told(storage.filesystem.dispose())).toBe(OK)
        expect(await storage.reread("a.txt")).toBe(NEW)
      },
      3 * LIMIT_MS,
    )

    test("refuses more data with the cause, and takes a delete", async () => {
      const { root, free } = await failedCommit(open)
      const file = await root.open("a.txt", { access: "readwrite" })
      expect(await told(file.write(enc.encode("more")))).toEqual(ENOSPC)
      await file.close()
      expect(await read(root, "a.txt")).toBe(NEW)
      expect(await told(root.mkdir("dir", { mode: 0o755 }))).toEqual(ENOSPC)
      expect(await told(root.unlink("a.txt"))).toBe(OK)
      void free()
      expect(await told(root.mkdir("dir", { mode: 0o755 }))).toBe(OK)
      expect(await told(root.sync())).toBe(OK)
      await root.close()
    })

    test("is told by the disposal of a volume still mounted", async () => {
      const { filesystem, workspace, reread } = await failedCommit(open)
      expect(await told(filesystem.dispose())).toEqual(unsaved(workspace))
      expect(await reread("a.txt")).toBe(OLD)
    })

    test("is told by the last close and the disposal of a volume detached since", async () => {
      const { filesystem, workspace, mount, root } = await failedCommit(open)
      expect(await told(filesystem.mounts.unmount(mount, { detach: true }))).toBe(OK)
      expect(await told(root.close())).toEqual(ENOSPC)
      expect(await told(filesystem.dispose())).toEqual(unsaved(workspace))
    })

    test("keeps an unmount from dropping the writes", async () => {
      const { filesystem, mount, root, free, reread } = await failedCommit(open)
      await root.close()
      expect(await told(filesystem.mounts.unmount(mount))).toEqual(ENOSPC)
      void free()
      expect(await told(filesystem.mounts.unmount(mount))).toBe(OK)
      expect(await told(filesystem.dispose())).toBe(OK)
      expect(await reread("a.txt")).toBe(NEW)
    })
  })

test("a write the browser cuts short for its quota is ENOSPC", async () => {
  const { filesystem, browser, root } = await opfsStorage().then(withRoot)
  await write(root, "a.txt", OLD)
  await root.sync()
  browser.hooks.writesNothing = (name) => name !== DISKFS_OPFS_META
  await write(root, "a.txt", NEW)
  expect(await told(root.sync())).toMatchObject({ errno: Errno.ENOSPC })
  browser.hooks.writesNothing = undefined
  expect(await told(root.sync())).toBe(OK)
  expect(await read(root, "a.txt")).toBe(NEW)
  await root.close()
  expect(await told(filesystem.dispose())).toBe(OK)
})

test("a detached volume's writes are saved in the background", async () => {
  const { filesystem, mount, root, free, reread } = await opfsStorage().then(withRoot)
  const file = await root.open("a.txt", { access: "readwrite", create: true })
  await root.sync()
  expect(await told(filesystem.mounts.unmount(mount, { detach: true }))).toBe(OK)
  // The detach is a change too, and starts a background commit while the disk is still mounted.
  await Bun.sleep(5 * BACKGROUND_COMMIT_MS)
  const landed = free()
  await file.write(enc.encode(NEW))
  // Only the background commit can land this while the file stays open.
  expect(await told(landed)).toBe(OK)
  await file.close()
  await root.close()
  expect(await told(filesystem.dispose())).toBe(OK)
  expect(await reread("a.txt")).toBe(NEW)
})

describe("the last close of a detached volume and a sync of every filesystem at once", () => {
  async function lastClose() {
    const storage = await opfsStorage().then(withRoot)
    const { filesystem, mount, root } = storage
    const file = await root.open("a.txt", { access: "readwrite", create: true })
    await root.sync()
    await root.close()
    expect(await told(filesystem.mounts.unmount(mount, { detach: true }))).toBe(OK)
    return { ...storage, file }
  }

  test("fail with the cause when the last commit finds no room", async () => {
    const { filesystem, workspace, file, fill } = await lastClose()
    void fill()
    await file.write(enc.encode(NEW))
    const closing = told(file.close())
    expect(await told(filesystem.sync())).toEqual(ENOSPC)
    expect(await closing).toEqual(ENOSPC)
    // Nothing waits anymore, so a later sync has nothing to report. Disposal still does.
    expect(await told(filesystem.sync())).toBe(OK)
    expect(await told(filesystem.dispose())).toEqual(unsaved(workspace))
  })

  test("succeed only once the last commit has landed", async () => {
    const { filesystem, file, free, reread } = await lastClose()
    let saved = false
    void free().then(() => (saved = true))
    await file.write(enc.encode(NEW))
    const closing = told(file.close())
    expect(await told(filesystem.sync())).toBe(OK)
    expect(saved).toBe(true)
    expect(await closing).toBe(OK)
    expect(await told(filesystem.dispose())).toBe(OK)
    expect(await reread("a.txt")).toBe(NEW)
  })
})

test.each([
  { when: "marks a volume as changed", savedBefore: false },
  { when: "publishes a root", savedBefore: true },
])("a commit the browser cuts short as it $when is ENOSPC", async ({ savedBefore }) => {
  const { filesystem, browser, root } = await opfsStorage().then(withRoot)
  const save = (operation: string) =>
    root.replaceSymlink("link", operation, { operation, durability: "durable" })
  // The first change since the volume was opened also writes a token of the new owner.
  if (savedBefore) await save("before")
  browser.hooks.writesNothing = (name) => name === DISKFS_OPFS_META
  expect(await told(save("full"))).toMatchObject({ errno: Errno.ENOSPC })
  browser.hooks.writesNothing = undefined
  await root.close()
  await told(filesystem.dispose())
})

test("a workspace list entry the browser cuts short for its quota is ENOSPC", async () => {
  const browser = withBrowserStorage()
  browser.hooks.writesNothing = () => true
  expect(await told(createBrowserWorkspacesApi().create({ name: "full" }))).toMatchObject({
    errno: Errno.ENOSPC,
  })
  browser.hooks.writesNothing = undefined
  expect(await told(createBrowserWorkspacesApi().create({ name: "full" }))).toBe(OK)
})

test("a disposal names every workspace it could not save", async () => {
  const { filesystem, workspace, root, fill } = await opfsStorage().then(withRoot)
  const other = await createBrowserWorkspacesApi().create({ name: "other" })
  await filesystem.mounts.mount(diskMount(other.id, "/other"))
  await filesystem.sync()
  void fill()
  await write(root, "a.txt", NEW)
  await filesystem.writeFile("/other/b.txt", NEW)
  const heard = await rejection(limited(filesystem.dispose()))
  expect(heard).toMatchObject({ errno: Errno.ENOSPC })
  for (const id of [workspace, other.id])
    expect(String(heard)).toContain(`Workspace ${id}: ${FULL}`)
})

async function withRoot(storage: OpfsStorage) {
  return { ...storage, root: await storage.filesystem.root("/mnt") }
}

/** Resolves once the page reports its storage parked. */
function parked(filesystem: SharedFilesystem): Promise<void> {
  const seen = Promise.withResolvers<void>()
  filesystem.onStateChange = (state) => {
    if (state.parked) seen.resolve()
  }
  if (filesystem.state.parked) seen.resolve()
  return seen.promise
}

/** The page hides right after `a.txt` was replaced, and the park's own commit finds no space. */
async function hiddenWhileFull() {
  const storage = await opfsStorage("opfs")
  const root = await storage.filesystem.root("/mnt")
  await write(root, "a.txt", OLD)
  await storage.filesystem.sync()
  const refused = storage.fill()
  await write(root, "a.txt", NEW)
  storage.page.emit(PageSignal.Hidden)
  await limited(refused)
  return { ...storage, root }
}

/** Resolves once `attempts` more commits found no space. */
async function refusedAgain(storage: Storage, attempts: number): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) await limited(storage.fill())
}

describe("a page that hides while its storage is full", () => {
  test("parks once the writes are saved, when space comes back", async () => {
    const { filesystem, free, locked, root, reread } = await hiddenWhileFull()
    void free()
    await limited(parked(filesystem))
    expect(locked()).toBe(false)
    expect(await told(root.close())).toBe(OK)
    expect(await told(filesystem.dispose())).toBe(OK)
    expect(await reread("a.txt")).toBe(NEW)
  })

  test("keeps its lock and the writes while there is none, and disposal is told", async () => {
    const storage = await hiddenWhileFull()
    const { filesystem, workspace, locked, root, reread } = storage
    await refusedAgain(storage, 2)
    expect(filesystem.state.parked).not.toBe(true)
    expect(locked()).toBe(true)
    expect(await read(root, "a.txt")).toBe(NEW)
    expect(await told(root.sync())).toEqual(ENOSPC)
    expect(await told(filesystem.dispose())).toEqual(unsaved(workspace))
    expect(await reread("a.txt")).toBe(OLD)
  })

  test("parks later, once space comes back after several attempts", async () => {
    const storage = await hiddenWhileFull()
    const { filesystem, free, locked, reread } = storage
    await refusedAgain(storage, 2)
    void free()
    await limited(parked(filesystem))
    expect(locked()).toBe(false)
    expect(await told(filesystem.dispose())).toBe(OK)
    expect(await reread("a.txt")).toBe(NEW)
  })
})
