import { afterEach, describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { memoryDisks } from "../testing/memory-disks.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { SyncCaller } from "../vfs/engine-helpers.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { catalogMountHarness, diskMount } from "./fixtures/catalog-mount-harness.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

/**
 * Who hears what when a volume's final commit, its disk's close and its transport's close each
 * succeed or fail, for every way a volume goes away. Nothing that failed may go untold, and one
 * cause is one error, with its own code and message.
 */

const { cleanup } = catalogMountHarness(afterEach)

const OK = "ok"
const FAULT = "Publication faulted; reopen required for recovery"
const COMMIT = "commit failed"
const DISK = "disk close failed"
const TRANSPORT = "transport close failed"
const LOST = "I/O worker failed"
const FULL = "storage is full"
const UNSAVED = "The volume lost its storage before it was saved"

const Commit = {
  Fine: "fine",
  Failed: "failed",
  /** The site has no room: the commit fails, and the disk stays sound. */
  Full: "refused for space",
  /** An earlier fault makes the release skip its commit. */
  Skipped: "skipped",
  /** The I/O Worker is gone: the commit is skipped and the disk's close fails for that cause. */
  Lost: "lost",
} as const
type Commit = (typeof Commit)[keyof typeof Commit]

const Way = { Unmounted: "unmounted", Detached: "detached", Open: "open at disposal" } as const
type Way = (typeof Way)[keyof typeof Way]

interface Script {
  readonly commit: Commit
  readonly diskFails: boolean
  readonly transportFails: boolean
}

class ScriptedDisk extends FaultingMemoryDisk {
  loss: Error | undefined
  faulted = false
  failCommits = false
  full = false
  /** The disk breaks on the next write of blocks. */
  breakOnWrite = false
  /** Called while a root is being published, which waits for the result. */
  onPublish = async () => {}

  constructor(private readonly script: Script) {
    super()
  }

  /** What the script does to the final commit happens from here on. */
  arm(): void {
    if (this.script.commit === Commit.Fine) return
    if (this.script.commit === Commit.Failed) {
      this.failCommits = true
      return
    }
    if (this.script.commit === Commit.Full) {
      this.full = true
      return
    }
    this.faulted = true
    if (this.script.commit === Commit.Lost) this.loss = new VfsErrnoError(Errno.EIO, LOST)
  }

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    await this.onPublish()
    if (this.failCommits) throw new VfsErrnoError(Errno.EIO, COMMIT)
    return super.publishRoot(...args)
  }

  override async writeBatch(...args: Parameters<FaultingMemoryDisk["writeBatch"]>) {
    if (this.full) throw new VfsErrnoError(Errno.ENOSPC, FULL)
    if (this.breakOnWrite) {
      this.faulted = true
      throw new VfsErrnoError(Errno.EIO, COMMIT)
    }
    return super.writeBatch(...args)
  }

  override async close(): Promise<void> {
    await super.close()
    if (this.loss) throw this.loss
    if (this.script.diskFails) throw new VfsErrnoError(Errno.EIO, DISK)
  }
}

/** A filesystem with the scripted volume at `/mnt`. */
async function scriptedVolume(script: Script) {
  const disk = new ScriptedDisk(script)
  const closed = Promise.withResolvers<void>()
  const hooks = { beforeUnlink: () => {} }
  class Engine extends VfsEngine {
    // The background sync would commit at a time no test controls.
    override async syncAll(caller: SyncCaller) {
      return caller === SyncCaller.KERNEL ? [] : super.syncAll(caller)
    }

    override unmount(...[id, options]: Parameters<VfsEngine["unmount"]>) {
      const commit = options?.beforeDriverRelease
      if (!commit) return super.unmount(id, options)
      const beforeDriverRelease = () => commit().then(hooks.beforeUnlink)
      return super.unmount(id, { ...options, beforeDriverRelease })
    }
  }
  const Kernel = kernelWorkerClass({
    host: {
      ...memoryDisks(),
      createEngine: (tmpfsBudget) => new Engine({ tmpfsBudget }),
      openDisk: async () => ({
        disk,
        close: async () => {
          closed.resolve()
          if (script.transportFails) throw new VfsErrnoError(Errno.EIO, TRANSPORT)
        },
      }),
    },
  })
  const filesystem = new SharedFilesystem({
    storage: "memory",
    worker: () => new Kernel() as unknown as Worker,
  })
  cleanup.push(() => filesystem.dispose())
  await filesystem.ready()
  const mount = await filesystem.mounts.mount(diskMount("scripted"))
  const root = await filesystem.root("/mnt")
  const file = await root.open("a.txt", { access: "readwrite", create: true })
  await root.sync()
  await file.write(new TextEncoder().encode("data"))
  await root.close()
  const dispose = () => filesystem.dispose()
  return { filesystem, mount, file, disk, closed: closed.promise, hooks, dispose }
}

type Volume = Awaited<ReturnType<typeof scriptedVolume>>

/** What each caller heard, always with the code of its causes. */
async function heard(step: Promise<unknown>): Promise<string> {
  try {
    await step
    return OK
  } catch (error) {
    const { message, errno } = error as { message: string; errno?: number }
    expect(errno).toBe(message.endsWith(FULL) ? Errno.ENOSPC : Errno.EIO)
    return message
  }
}

const ways: Readonly<Record<Way, (volume: Volume, commit: Commit) => Promise<string[]>>> = {
  /** A fault found after the unmount's own commit, so that the release meets it. */
  async [Way.Unmounted](volume, commit) {
    const { filesystem, mount, file, disk, hooks, dispose } = volume
    await file.close()
    if (commit === Commit.Failed) disk.arm()
    else hooks.beforeUnlink = () => disk.arm()
    return [await heard(filesystem.mounts.unmount(mount.id)), await heard(dispose())]
  },
  /** The page closes the last file, and the volume has finished closing before disposal. */
  async [Way.Detached]({ filesystem, mount, file, disk, closed, dispose }) {
    const unmounted = await heard(filesystem.mounts.unmount(mount.id, { detach: true }))
    expect(unmounted).toBe(OK)
    disk.arm()
    const closer = await heard(file.close())
    await closed
    return [closer, await heard(dispose())]
  },
  async [Way.Open]({ disk, dispose }) {
    disk.arm()
    return [await heard(dispose())]
  },
}

/** Disposal covers every volume, so it names the one that failed. */
const disposal = (...causes: string[]) => `Workspace scripted: ${causes.join("; ")}`
const close = (...causes: string[]) => `Volume close failed: ${causes.join("; ")}`
const release = (...causes: string[]) => `Volume release failed: ${causes.join("; ")}`

const both = { diskFails: true, transportFails: true }
const neither = { diskFails: false, transportFails: false }
const diskOnly = { diskFails: true, transportFails: false }
const transportOnly = { diskFails: false, transportFails: true }

type Row = readonly [commit: Commit, closes: Omit<Script, "commit">, heard: readonly string[]]

/** What the unmount's caller hears, then disposal's. */
const unmounted: readonly Row[] = [
  [Commit.Fine, neither, [OK, OK]],
  [Commit.Fine, diskOnly, [DISK, OK]],
  [Commit.Fine, transportOnly, [TRANSPORT, OK]],
  [Commit.Fine, both, [close(DISK, TRANSPORT), OK]],
  // The unmount's own commit fails and the volume stays mounted, so disposal closes it.
  [Commit.Failed, neither, [COMMIT, disposal(FAULT)]],
  [Commit.Failed, diskOnly, [COMMIT, disposal(FAULT, DISK)]],
  [Commit.Failed, transportOnly, [COMMIT, disposal(FAULT, TRANSPORT)]],
  [Commit.Failed, both, [COMMIT, disposal(FAULT, DISK, TRANSPORT)]],
  [Commit.Skipped, neither, [FAULT, OK]],
  [Commit.Skipped, diskOnly, [close(FAULT, DISK), OK]],
  [Commit.Skipped, transportOnly, [close(FAULT, TRANSPORT), OK]],
  [Commit.Skipped, both, [close(FAULT, DISK, TRANSPORT), OK]],
  [Commit.Lost, neither, [LOST, OK]],
  [Commit.Lost, transportOnly, [close(LOST, TRANSPORT), OK]],
]

/** What the last closer hears, then disposal's caller, who hears everything. */
const detached: readonly Row[] = [
  [Commit.Fine, neither, [OK, OK]],
  [Commit.Fine, diskOnly, [DISK, disposal(DISK)]],
  [Commit.Fine, transportOnly, [OK, disposal(TRANSPORT)]],
  [Commit.Fine, both, [DISK, disposal(DISK, TRANSPORT)]],
  [Commit.Failed, neither, [COMMIT, disposal(COMMIT)]],
  [Commit.Failed, diskOnly, [release(COMMIT, DISK), disposal(COMMIT, DISK)]],
  [Commit.Failed, transportOnly, [COMMIT, disposal(COMMIT, TRANSPORT)]],
  [Commit.Failed, both, [release(COMMIT, DISK), disposal(COMMIT, DISK, TRANSPORT)]],
  [Commit.Skipped, neither, [OK, disposal(FAULT)]],
  [Commit.Skipped, diskOnly, [DISK, disposal(FAULT, DISK)]],
  [Commit.Skipped, transportOnly, [OK, disposal(FAULT, TRANSPORT)]],
  [Commit.Skipped, both, [DISK, disposal(FAULT, DISK, TRANSPORT)]],
  [Commit.Lost, neither, [LOST, disposal(LOST)]],
  [Commit.Lost, transportOnly, [LOST, disposal(LOST, TRANSPORT)]],
]

const open: readonly Row[] = [
  [Commit.Fine, neither, [OK]],
  [Commit.Fine, diskOnly, [disposal(DISK)]],
  [Commit.Fine, transportOnly, [disposal(TRANSPORT)]],
  [Commit.Fine, both, [disposal(DISK, TRANSPORT)]],
  [Commit.Failed, neither, [disposal(COMMIT)]],
  [Commit.Failed, diskOnly, [disposal(COMMIT, DISK)]],
  [Commit.Failed, transportOnly, [disposal(COMMIT, TRANSPORT)]],
  [Commit.Failed, both, [disposal(COMMIT, DISK, TRANSPORT)]],
  [Commit.Skipped, neither, [disposal(FAULT)]],
  [Commit.Skipped, diskOnly, [disposal(FAULT, DISK)]],
  [Commit.Skipped, transportOnly, [disposal(FAULT, TRANSPORT)]],
  [Commit.Skipped, both, [disposal(FAULT, DISK, TRANSPORT)]],
  [Commit.Lost, neither, [disposal(LOST)]],
  [Commit.Lost, transportOnly, [disposal(LOST, TRANSPORT)]],
]

const tables: readonly (readonly [Way, readonly Row[]])[] = [
  [Way.Unmounted, unmounted],
  [Way.Detached, detached],
  [Way.Open, open],
]

const outcome = (fails: boolean) => (fails ? "fails" : "fine")

for (const [way, rows] of tables)
  describe(way, () => {
    for (const [commit, closes, expected] of rows)
      test(`commit ${commit}, disk close ${outcome(closes.diskFails)}, transport close ${outcome(closes.transportFails)}`, async () => {
        const volume = await scriptedVolume({ commit, ...closes })
        expect(await ways[way](volume, commit)).toEqual([...expected])
      })
  })

test("an unmount that fails for another reason leaves the volume's record for disposal", async () => {
  const script: Script = { commit: Commit.Skipped, ...neither }
  const { filesystem, mount, file, disk, closed, dispose } = await scriptedVolume(script)
  await expect(filesystem.mounts.unmount(mount.id)).rejects.toMatchObject({ errno: Errno.EBUSY })
  disk.arm()
  // The second finds the mount gone while the first one's volume is still closing.
  const [first, second] = [{ detach: true }, { detach: false }].map((options) =>
    filesystem.mounts.unmount(mount.id, options).then(
      () => OK,
      (error: { errno?: number }) => error.errno,
    ),
  )
  expect(await Promise.all([first, second])).toEqual([OK, Errno.ENOENT])
  await file.close()
  await closed
  expect(await heard(dispose())).toBe(disposal(FAULT))
})

/** What a commit that lost writes may be heard to fail with. */
const losses: Readonly<Record<Commit, readonly string[]>> = {
  [Commit.Fine]: [OK],
  [Commit.Failed]: [COMMIT, FAULT],
  [Commit.Full]: [FULL],
  [Commit.Skipped]: [FAULT],
  [Commit.Lost]: [LOST],
}

/** When `filesystem.sync()` is called, against the step that ends a detached volume. */
const syncs: Readonly<
  Record<string, (sync: () => Promise<string>, end: () => Promise<string>) => Promise<string>>
> = {
  "called just before": async (sync, end) => (await Promise.all([sync(), end()]))[0],
  "called meanwhile": async (sync, end) => (await Promise.all([end(), sync()]))[1],
  "called after": async (sync, end) => {
    await end()
    return sync()
  },
}

describe("a sync of every filesystem", () => {
  async function detachedVolume(commit: Commit, diskFails = false) {
    const script = { commit, diskFails, transportFails: false }
    const volume = await scriptedVolume(script)
    const { filesystem, mount, disk } = volume
    expect(await heard(filesystem.mounts.unmount(mount.id, { detach: true }))).toBe(OK)
    disk.arm()
    return { ...volume, sync: () => heard(filesystem.sync()) }
  }

  for (const commit of Object.values(Commit))
    for (const [when, call] of Object.entries(syncs))
      test(`${when} the last close of a detached volume whose last commit is ${commit}`, async () => {
        const { file, sync, closed, dispose } = await detachedVolume(commit)
        expect(losses[commit]).toContain(await call(sync, () => heard(file.close())))
        await closed
        // A sync the close overtook failed by itself, so one more may tell what the close lost.
        if (when === "called just before") await sync()
        expect(await sync()).toBe(OK)
        const disposed = losses[commit].map((cause) => (cause === OK ? OK : disposal(cause)))
        expect(disposed).toContain(await heard(dispose()))
      })

  for (const [when, call] of Object.entries(syncs))
    test(`${when} a close that saved everything succeeds though the disk did not close`, async () => {
      const { file, sync, dispose } = await detachedVolume(Commit.Fine, true)
      expect(await call(sync, () => heard(file.close()))).toBe(OK)
      expect(await heard(dispose())).toBe(disposal(DISK))
    })

  test.each(Object.values(Commit))(
    "called just before a disposal hears of a detached volume whose last commit is %s",
    async (commit) => {
      const { sync, dispose } = await detachedVolume(commit)
      const [synced] = await Promise.all([sync(), heard(dispose())])
      expect(losses[commit]).toContain(synced)
    },
  )

  /** An engine whose one volume is detached with an open file that has unsaved data. */
  async function detachedEngine() {
    const disk = new ScriptedDisk({
      commit: Commit.Skipped,
      diskFails: false,
      transportFails: false,
    })
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
    const engine = new VfsEngine()
    const mount = await engine.mount({ at: "/", driver })
    const root = await engine.openRoot("/")
    const file = await root.open("a.txt", { access: "readwrite", create: true })
    await root.close()
    await engine.unmount(mount.id, { detach: true })
    const sync = (caller: SyncCaller) => heard(engine.syncAll(caller))
    return { disk, driver, file, sync }
  }

  test("by the kernel or a guest leaves what a close lost to be told to the page, once", async () => {
    const { disk, file, sync } = await detachedEngine()
    disk.arm()
    expect(await heard(file.close())).toBe(OK)
    expect(await sync(SyncCaller.KERNEL)).toBe(OK)
    expect(await sync(SyncCaller.GUEST)).toBe(FAULT)
    expect(await sync(SyncCaller.PAGE)).toBe(FAULT)
    expect(await sync(SyncCaller.PAGE)).toBe(OK)
    expect(await sync(SyncCaller.GUEST)).toBe(OK)
  })

  test("does not wait for the release of a filesystem that keeps nothing unsaved", async () => {
    class EndlessRelease extends TmpfsDriver {
      override release = () => new Promise<void>(() => {})
    }
    const engine = new VfsEngine()
    const mount = await engine.mount({ at: "/", driver: new EndlessRelease() })
    const root = await engine.openRoot("/")
    await engine.unmount(mount.id, { detach: true })
    void root.close()
    expect(await heard(engine.syncAll(SyncCaller.PAGE))).toBe(OK)
  })

  test.each([
    { left: "unsaved data", saved: false, told: UNSAVED },
    { left: "nothing unsaved", saved: true, told: OK },
  ])("hears of a volume that let go of its storage with $left", async ({ saved, told }) => {
    const { driver, file, sync } = await detachedEngine()
    if (saved) expect(await sync(SyncCaller.PAGE)).toBe(OK)
    driver.relinquish()
    const closing = heard(file.close())
    expect(await sync(SyncCaller.PAGE)).toBe(told)
    expect(await closing).toBe(OK)
    expect(await sync(SyncCaller.PAGE)).toBe(OK)
  })

  test.each([
    { step: "writing blocks", broken: { breakOnWrite: true } },
    { step: "publishing a root", broken: { failCommits: true } },
  ])("hears of a volume that broke while $step and then let go of its storage", async (row) => {
    const { disk, driver, file, sync } = await detachedEngine()
    Object.assign(disk, row.broken)
    expect(await sync(SyncCaller.KERNEL)).toBe(COMMIT)
    driver.relinquish()
    expect(await heard(file.close())).toBe(OK)
    expect(await sync(SyncCaller.PAGE)).toBe(UNSAVED)
    expect(await sync(SyncCaller.PAGE)).toBe(OK)
  })

  /** Holds the next root the disk is asked to publish. */
  function holdRoot(disk: ScriptedDisk) {
    const publish = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    disk.onPublish = () => {
      started.resolve()
      return publish.promise
    }
    return { started: started.promise, publish: publish.resolve }
  }

  test.each([
    { ends: "lands", failCommits: false, earlier: OK, told: OK },
    { ends: "fails", failCommits: true, earlier: COMMIT, told: UNSAVED },
  ])("waits for a root that $ends after the volume let go of its storage", async (row) => {
    const { disk, driver, file, sync } = await detachedEngine()
    const { started, publish } = holdRoot(disk)
    const earlier = sync(SyncCaller.KERNEL)
    await started
    driver.relinquish()
    const closing = heard(file.close())
    const synced = sync(SyncCaller.PAGE)
    // Long enough for a sync that does not wait for the root to answer too early.
    await Bun.sleep(5)
    disk.failCommits = row.failCommits
    publish()
    expect(await earlier).toBe(row.earlier)
    expect(await synced).toBe(row.told)
    expect(await closing).toBe(OK)
  })

  test.each([
    { ends: "lands", failCommits: false, closed: OK, told: OK },
    { ends: "fails", failCommits: true, closed: COMMIT, told: UNSAVED },
  ])("hears how a last commit $ends once its volume let go of its storage", async (row) => {
    const { disk, driver, file, sync } = await detachedEngine()
    const { started, publish } = holdRoot(disk)
    const closing = heard(file.close())
    await started
    driver.relinquish()
    disk.failCommits = row.failCommits
    publish()
    expect(await closing).toBe(row.closed)
    expect(await sync(SyncCaller.PAGE)).toBe(row.told)
    expect(await sync(SyncCaller.PAGE)).toBe(OK)
  })
})
