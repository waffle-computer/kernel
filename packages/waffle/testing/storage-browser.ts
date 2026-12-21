import { SharedFilesystem } from "../browser/shared-fs.js"
import { crc32 } from "../vfs/diskfs/crc32.js"
import type { ExtentDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { FORMAT_MAJOR_V1, selectSuperblock } from "../vfs/diskfs/format.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_RESERVE,
  DISKFS_OPFS_ROOT,
  findStorageRoot,
} from "../vfs/diskfs/opfs-layout.js"
import {
  DEFAULT_HANDOFF_TIMEOUT_MS,
  DEFAULT_RUNTIME_OPFS_HANDLES,
} from "../vfs/diskfs/opfs-messages.js"
import { Errno, isVfsErrnoError } from "../vfs/errno.js"
import { createOpfsWorkspacesApi } from "../vfs/public/browser-workspaces.js"
import {
  Durability,
  StatManyStatus,
  type RootedFilesystem,
  type WorkspacesApi,
} from "../vfs/public/types.js"
import { OwnerLossReason, VfsError, type OwnerLoss, VfsErrorCode } from "../vfs/runtime-bridge.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import {
  PageLifecycle,
  PageSignal,
  StorageParkPolicy,
  type PageLifecycleSource,
} from "../vfs/ownership/page-lifecycle.js"
import { listed } from "../vfs/diskfs/storage-availability.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { BLOCK_SIZE, DEFAULT_GUEST_GID, DEFAULT_GUEST_UID } from "../vfs/types.js"
import { runtimeOpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { ClearStorageTypes, type ListedTests } from "./page-runner/storage-worker.js"
import {
  encodeOpfsDirectory,
  OPFS_TEST_PREFIX,
  afterHandoff,
  disksDirectory,
  opfsVolumeDirectory,
  removeOpfsDirectoryEntry,
  withStorageCleanup,
  type StorageAllocationHooks,
} from "./storage-allocation.js"
import { removeOpfsVolumeDirectory } from "../vfs/public/browser-workspace-disk.js"
import {
  breakSite,
  clearAtEveryLookup,
  clearBeforeCleanup,
  clearDuringDiagnosis,
  clearUnderNewPage,
} from "./storage-cleared-lookup.js"
import {
  clearWhileExtentReclaimWaits,
  clearWhileVolumeRemovalWaits,
} from "./storage-cleared-removal.js"
import { startGuestWriter } from "./storage-guest-writer.js"
import { clearAll, clearSiteData } from "./storage-runner-request.js"
import { firstMessage, holdOpfsFile } from "./storage-sync-hold.js"

export { saveWorkspace } from "./storage-cleared-lookup.js"

/** One browser storage case. `run()` owns every workspace it allocates. */
export interface BrowserStorageTest {
  readonly label: string
  /** The case needs a browser profile on disk, not an off-the-record one. */
  readonly profileOnDisk?: boolean
  run(): Promise<void>
}

interface WorkspaceCase {
  /** Requires the runner to clear all site data under an open page. */
  readonly requiresClear?: boolean
  readonly label: string
  /** Number of independent workspaces the case opens, suffixed `-0`, `-1`, ... */
  readonly workspaces: number
  /** Chromium keeps an off-the-record profile's OPFS in memory; this case needs it on disk. */
  readonly profileOnDisk?: boolean
  run(
    open: OpenWorkspace,
    physicalBytes: (index: number) => Promise<number>,
    workspace: (index: number) => string,
    fixture: (index: number) => WorkspaceFixture,
  ): Promise<void>
}

/**
 * Open workspace `index`. A wrapper can instrument the supplied Worker and returns the entry
 * URL followed by any supporting blob URLs, all owned by the case. A case that drives page
 * visibility itself passes its own lifecycle, with a park policy.
 */
type OpenWorkspace = (
  index: number,
  wrap?: (workerURL: string | URL) => readonly string[],
  parking?: { readonly lifecycle: PageLifecycle; readonly park: StorageParkPolicy },
) => Promise<SharedFilesystem>

/** The extent file whose sync access handle the new owner was first refused. */
interface ExtentRefusal {
  readonly file: string
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

interface WorkspaceFixture {
  readonly workspace: string
  readonly filesystemWorkerURL: string | URL
}

const FUTURE_FORMAT = FORMAT_MAJOR_V1 + 1

/** Open the fixture's OPFS volume through `OpfsExtentDisk` and hand it to `use`. */
async function withFixtureDisk(
  fixture: WorkspaceFixture,
  use: (disk: ExtentDisk) => Promise<void>,
): Promise<void> {
  const owner = runtimeOpfsIoHost.owner({ worker: fixture.filesystemWorkerURL })
  try {
    const lease = await owner.open()
    await use(
      await OpfsExtentDisk.open({
        port: lease.opfsPort,
        maxHandles: lease.maxHandles,
        handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
        dirName: fixture.workspace,
        incarnation: 1,
      }),
    )
  } finally {
    await owner.stop(false)
  }
}

/**
 * Format a real version 1 volume, then publish a newer copy of its active superblock with `edit`
 * applied and the slot CRC recomputed. The root record and every other v1 structure stay intact.
 */
async function seedSuperblock(
  fixture: WorkspaceFixture,
  edit: (view: DataView) => void,
  formatFirst = true,
): Promise<void> {
  if (formatFirst) {
    await withFixtureDisk(fixture, async (disk) => {
      await (
        await DiskfsDriver.open(disk, {
          formatIfEmpty: true,
          uid: DEFAULT_GUEST_UID,
          gid: DEFAULT_GUEST_GID,
        })
      ).release()
    })
  }
  await withFixtureDisk(fixture, async (disk) => {
    try {
      const slots = [new Uint8Array(BLOCK_SIZE), new Uint8Array(BLOCK_SIZE)] as const
      await disk.readMeta(0, slots[0])
      await disk.readMeta(1, slots[1])
      const { activeSlot, envelope } = selectSuperblock(slots[0], slots[1])
      const slot = new Uint8Array(slots[activeSlot])
      const view = new DataView(slot.buffer)
      view.setBigUint64(32, envelope.commitSequence + 1n, true)
      edit(view)
      view.setUint32(BLOCK_SIZE - 4, 0, true)
      view.setUint32(BLOCK_SIZE - 4, crc32(slot, 0, BLOCK_SIZE), true)
      await disk.publishRoot(envelope.commitSequence, activeSlot === 0 ? 1 : 0, slot)
    } finally {
      await disk.close()
    }
  })
}

const majorVersion = (major: number) => (view: DataView) => view.setUint32(8, major, true)

/** Start a runtime on the fixture's OPFS volume and check the error its filesystem start reports. */
async function expectStartupError(
  fixture: WorkspaceFixture,
  inspect: (error: unknown) => void,
): Promise<void> {
  const { createRuntime } = await import("../runtime.js")
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: fixture.workspace },
    workers: { fs: fixture.filesystemWorkerURL },
  })
  let startupError: unknown
  try {
    startupError = await runtime.filesystem.ready().then(
      () => undefined,
      (error: unknown) => error,
    )
    check(startupError !== undefined, "Filesystem started on a volume it must refuse")
    inspect(startupError)
  } finally {
    await runtime.dispose().catch((error: unknown) => {
      if (startupError === undefined || error !== startupError) throw error
    })
  }
}

/** Damage is CORRUPT_DISK, which a named root may erase; a newer format never is. */
function expectCorrupt(message: string): (error: unknown) => void {
  return (error) => {
    check(isCorruptDisk(error), `Expected VfsError CORRUPT_DISK, got ${String(error)}`)
    check(error.message === message, `Wrong corrupt-disk reason: ${error.message}`)
  }
}

function isCorruptDisk(error: unknown): error is VfsError {
  return error instanceof VfsError && error.code === VfsErrorCode.CorruptDisk
}

function isPlainEio(error: unknown): error is Error {
  return !(error instanceof VfsError) && isVfsErrnoError(error) && error.errno === Errno.EIO
}

function expectUnsupported(message: string): (error: unknown) => void {
  return (error) => {
    check(
      error instanceof VfsError && error.code === VfsErrorCode.UnsupportedFormat,
      `Expected VfsError UNSUPPORTED_FORMAT, got ${String(error)}`,
    )
    check(error.message === message, `Wrong unsupported-format reason: ${error.message}`)
  }
}

/** Bytes a closed OPFS diskfs volume occupies across its files, without the room it holds back. */
async function physicalBytes(workspace: string): Promise<number> {
  const dir = await opfsVolumeDirectory(workspace)
  if (!dir) throw new Error(`No OPFS volume for ${workspace}`)
  let total = 0
  for await (const { kind, name } of listed(dir)) {
    if (kind === "file" && name !== DISKFS_OPFS_RESERVE) {
      total += (await (await dir.getFileHandle(name)).getFile()).size
    }
  }
  return total
}

function extentContentionProbe(channel: string): string {
  return `const channel = new BroadcastChannel(${JSON.stringify(channel)});
const prototype = FileSystemFileHandle.prototype;
const create = prototype.createSyncAccessHandle;
let contended = false;
prototype.createSyncAccessHandle = async function () {
  if (contended || this.name === "meta") return create.call(this);
  contended = true;
  const held = await create.call(this);
  let refused = true;
  try {
    const handle = await create.call(this);
    refused = false;
    return handle;
  } finally {
    held.close();
    if (refused) channel.postMessage({ file: this.name });
  }
};`
}

/** Each harness open waits this long for a stale OPFS handle before it fails. */
const HARNESS_HANDOFF_MS = 8_000
/** A stale `meta` handle closes partway through the successor's handoff budget. */
const STALE_META_HOLD_MS = 3_500

function instrumentWorker(workerURL: string | URL, probe: string): string[] {
  const target = new URL(workerURL, globalThis.location.href).href
  const probeURL = URL.createObjectURL(new Blob([probe], { type: "text/javascript" }))
  const entry = `import ${JSON.stringify(probeURL)};\nimport ${JSON.stringify(target)};\n`
  return [URL.createObjectURL(new Blob([entry], { type: "text/javascript" })), probeURL]
}

const MIB = 1024 * 1024
/** Files that together fill several extents, so the I/O Worker holds a handle on each. */
const SPREAD_FILES = 4
const SPREAD_FILE_BYTES = 6 * MIB
/** Disposal ends long before this; reaching it means it hangs. */
const DISPOSE_HANG_CAP_MS = 60_000

function spreadBytes(file: number): Uint8Array {
  const bytes = new Uint8Array(SPREAD_FILE_BYTES)
  for (let offset = 0; offset < bytes.byteLength; offset += BLOCK_SIZE) bytes[offset] = file + 1
  return bytes
}

const OPFS_DIRECT_MAX_BYTES = 256 * 1024 - 1
const OPFS_STAGED_BYTES = 256 * 1024

function opfsPatternedBytes(length: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i++) bytes[i] = (seed + i * 17 + (i >>> 8)) & 0xff
  return bytes
}

/**
 * Complete-file Uint8Array publication (`< 256 KiB` direct and `>= 256 KiB` staged), FileStage
 * receipt interoperability, and `statMany` (including revived per-path `VfsErrnoError`) across
 * real OPFS persistence and reopen.
 */
async function completePublishAndStatMany(open: OpenWorkspace): Promise<void> {
  const first = await open(0)
  const root = await first.root("/")
  const smallBytes = textEncoder.encode("opfs-direct-small")
  const boundaryDirect = opfsPatternedBytes(OPFS_DIRECT_MAX_BYTES, 11)
  const boundaryStaged = opfsPatternedBytes(OPFS_STAGED_BYTES, 29)
  const updatedDirect = textEncoder.encode("opfs-replaced-in-place")

  try {
    const pSmall = await root.replaceFile("small.txt", smallBytes, {
      operation: "opfs-small-create",
      durability: Durability.DURABLE,
      mode: 0o640,
    })
    // Replay via FileStage against committed Uint8Array receipt must match exactly.
    const replayStage = await root.stageFile({ mode: 0o640 })
    await replayStage.write(smallBytes)
    await replayStage.finish()
    const replayed = await root.replaceFile("small.txt", replayStage, {
      operation: "opfs-small-create",
      durability: Durability.DURABLE,
    })
    check(
      replayed.version.file === pSmall.version.file &&
        replayed.receipt.commit === pSmall.receipt.commit,
      "FileStage replay of Uint8Array durable receipt diverged on OPFS",
    )

    const pReplaced = await root.replaceContent("small.txt", updatedDirect, {
      operation: "opfs-small-replace",
      ifVersion: pSmall.version,
      durability: Durability.DURABLE,
    })
    check(
      pReplaced.version.file === pSmall.version.file,
      "replaceContent Uint8Array did not preserve file identity on OPFS",
    )

    await root.replaceFile("direct-max.bin", boundaryDirect, {
      operation: "opfs-direct-max",
      durability: Durability.VISIBLE,
    })
    await root.replaceFile("staged-min.bin", boundaryStaged, {
      operation: "opfs-staged-min",
      durability: Durability.DURABLE,
    })

    const stats = await root.statMany([
      "small.txt",
      "direct-max.bin",
      "staged-min.bin",
      "absent.txt",
      "bad\0name",
    ])
    check(
      stats[0]?.status === StatManyStatus.OK &&
        stats[0].stat.size === BigInt(updatedDirect.byteLength) &&
        (stats[0].stat.mode & 0o7777) === 0o640,
      "statMany small.txt mismatch on OPFS",
    )
    check(
      stats[1]?.status === StatManyStatus.OK &&
        stats[1].stat.size === BigInt(OPFS_DIRECT_MAX_BYTES),
      "statMany direct-max.bin mismatch on OPFS",
    )
    check(
      stats[2]?.status === StatManyStatus.OK && stats[2].stat.size === BigInt(OPFS_STAGED_BYTES),
      "statMany staged-min.bin mismatch on OPFS",
    )
    check(stats[3]?.status === StatManyStatus.MISSING, "statMany missing entry mismatch on OPFS")
    check(
      stats[4]?.status === StatManyStatus.ERROR &&
        isVfsErrnoError(stats[4].error) &&
        stats[4].error.errno === Errno.EINVAL,
      "statMany NUL path did not revive as VfsErrnoError(EINVAL) over OPFS worker proxy",
    )
    await root.sync()
  } finally {
    await root.close()
    await first.dispose()
  }

  const second = await open(0)
  const reopenedRoot = await second.root("/")
  try {
    const readSmall = (await reopenedRoot.readFile("small.txt")).bytes
    const readDirect = (await reopenedRoot.readFile("direct-max.bin")).bytes
    const readStaged = (await reopenedRoot.readFile("staged-min.bin")).bytes
    check(
      textDecoder.decode(readSmall) === "opfs-replaced-in-place",
      "OPFS reopen lost replaceContent Uint8Array bytes",
    )
    check(
      readDirect.byteLength === boundaryDirect.byteLength &&
        readDirect.every((b, i) => b === boundaryDirect[i]),
      "OPFS reopen lost 256 KiB - 1 direct bytes",
    )
    check(
      readStaged.byteLength === boundaryStaged.byteLength &&
        readStaged.every((b, i) => b === boundaryStaged[i]),
      "OPFS reopen lost 256 KiB staged bytes",
    )
    const rec = await reopenedRoot.reconcile("opfs-small-replace")
    check(rec.status === "committed", "OPFS reopen lost durable Uint8Array operation receipt")
  } finally {
    await reopenedRoot.close()
    await second.dispose()
  }
}

/**
 * Disposal leaves the volume's handles to the I/O Worker's exit instead of closing each one. It
 * still completes, frees the workspace lock and leaves every committed byte for the next owner.
 */
async function disposeReleasesEveryExtent(
  open: OpenWorkspace,
  _measure: (index: number) => Promise<number>,
  workspace: (index: number) => string,
): Promise<void> {
  const first = await open(0)
  for (let file = 0; file < SPREAD_FILES; file++)
    await first.writeFile(`/spread-${file}.bin`, spreadBytes(file))
  await first.sync()
  let timer: ReturnType<typeof setTimeout> | undefined
  const hung = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Disposal hung")), DISPOSE_HANG_CAP_MS)
  })
  try {
    await Promise.race([first.dispose(), hung])
  } finally {
    clearTimeout(timer)
  }
  check(await workspaceLockFree(workspace(0)), "Disposal kept the workspace lock")
  const second = await open(0)
  for (let file = 0; file < SPREAD_FILES; file++) {
    const bytes = await second.readFile(`/spread-${file}.bin`)
    const expected = spreadBytes(file)
    check(
      bytes?.byteLength === expected.byteLength && bytes.every((byte, i) => byte === expected[i]),
      `/spread-${file}.bin lost its content across disposal`,
    )
  }
  await second.dispose()
}

/**
 * A volume's handles go only with its I/O Worker, so the workspace lock waits for the page to
 * prove that Worker stopped: a remount meanwhile is refused, and one after it opens at once.
 */
async function remountAfterOpfsExit(
  open: OpenWorkspace,
  _measure: (index: number) => Promise<number>,
  workspace: (index: number) => string,
): Promise<void> {
  const NativeWorker = globalThis.Worker
  let held: (() => void) | undefined
  let releaseMeta: (() => Promise<void>) | undefined
  let selected = false
  let stopTimer: ReturnType<typeof setTimeout> | undefined
  const terminateRequested = Promise.withResolvers<void>()
  const stopHeld = () => {
    const stop = held
    held = undefined
    stop?.()
  }
  globalThis.Worker = class extends NativeWorker {
    private readonly delayed: boolean

    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      this.delayed = !selected && options?.name === "waffle-opfs-io"
      if (!this.delayed) return
      selected = true
      held = () => super.terminate()
    }

    override terminate(): void {
      if (this.delayed) {
        terminateRequested.resolve()
        return
      }
      super.terminate()
    }
  }
  try {
    const first = await open(0)
    await first.writeFileDurable("/handoff.txt", "kept")
    const [root, ...support] = first.mounts.list()
    check(root && held, "Expected a named OPFS root and its page-owned Worker")
    for (const mount of support.toReversed()) await first.mounts.unmount(mount.id)
    let unmounted = false
    const unmounting = first.mounts.unmount(root.id).finally(() => {
      unmounted = true
    })
    await terminateRequested.promise

    const locked: unknown = await open(0).catch((reason: unknown) => reason)
    check(
      locked instanceof VfsError && locked.code === VfsErrorCode.WorkspaceBusy,
      `Expected workspace lock contention before OPFS exit proof, got ${String(locked)}`,
    )

    check(!unmounted, "The unmount settled before the OPFS I/O Worker stopped")
    stopHeld()
    await unmounting
    check(first.mounts.list().length === 0, "Unmount left the old root mounted")

    releaseMeta = await holdOpfsFile(workspace(0), DISKFS_OPFS_META)
    const contention: unknown = await open(0).catch((reason: unknown) => reason)
    const { disks } = (await findStorageRoot("OPFS test storage"))!
    const metaPath = `${disks}/${workspace(0)}/${DISKFS_OPFS_META}`
    // Every engine's contention error, WebKit's InvalidStateError included, is waited out.
    check(
      contention instanceof VfsError &&
        contention.code === VfsErrorCode.StorageHandoffTimeout &&
        contention.detail?.file === metaPath,
      `Expected the held meta handle to exhaust the handoff budget, got ${String(contention)}`,
    )

    // The final release below reports a failure of this one.
    stopTimer = setTimeout(() => void releaseMeta?.().catch(() => {}), STALE_META_HOLD_MS)
    const successor = await open(0)
    check((await successor.readText("/handoff.txt")) === "kept", "Remount lost committed data")
  } finally {
    clearTimeout(stopTimer)
    stopHeld()
    globalThis.Worker = NativeWorker
    await releaseMeta?.()
  }
}

const REPLACEMENT_ROUNDS = 30
const REPLACEMENT_READERS = 4

function replacementText(round: number): string {
  return `generation-${round}:`.padEnd(
    64 + (round % 7) * 1024,
    String.fromCharCode(97 + (round % 26)),
  )
}

async function readWholeFd(root: RootedFilesystem, path: string): Promise<string> {
  const fd = await root.open(path, { access: "read" })
  try {
    const into = new Uint8Array(Number((await fd.stat()).size))
    let filled = 0
    while (filled < into.byteLength) {
      const n = await fd.read(into.subarray(filled), { offset: BigInt(filled) })
      if (n === 0) break
      filled += n
    }
    return textDecoder.decode(into.subarray(0, filled))
  } finally {
    await fd.close()
  }
}

function replacementFailure(
  what: string,
  text: string | undefined,
  valid: ReadonlySet<string>,
): readonly string[] {
  if (text === undefined) return [`${what} found no file`]
  if (valid.has(text)) return []
  return [`${what} saw ${JSON.stringify(text.slice(0, 24))}`]
}

async function readReplacementOnce(
  filesystem: SharedFilesystem,
  root: RootedFilesystem,
  valid: ReadonlySet<string>,
  failures: string[],
): Promise<boolean> {
  try {
    if ((await filesystem.stat("/index")) === undefined) failures.push("stat found no file")
    failures.push(...replacementFailure("fd read", await readWholeFd(root, "index"), valid))
    const bytes = await filesystem.readFile("/index")
    failures.push(...replacementFailure("readFile", bytes && textDecoder.decode(bytes), valid))
    return true
  } catch (error) {
    failures.push(String(error))
    return false
  }
}

async function raceReplacements(filesystem: SharedFilesystem): Promise<void> {
  const root = await filesystem.root("/")
  await filesystem.writeFile("/index", replacementText(0))
  const valid = new Set([replacementText(0)])
  const failures: string[] = []
  let reads = 0
  let done = false
  const reader = async () => {
    while (!done) {
      if (await readReplacementOnce(filesystem, root, valid, failures)) reads++
    }
  }
  const writer = async () => {
    try {
      for (let round = 1; round <= REPLACEMENT_ROUNDS; round++) {
        valid.add(replacementText(round))
        await filesystem.writeFile("/index.lock", replacementText(round))
        await filesystem.move("/index.lock", "/index")
      }
    } finally {
      done = true
    }
  }
  await Promise.all([writer(), ...Array.from({ length: REPLACEMENT_READERS }, reader)])
  await root.close()
  check(reads > 0, "No reader finished a pass")
  check(
    failures.length === 0,
    `Readers failed ${failures.length} times: ${failures.slice(0, 5).join("; ")}`,
  )
  check(
    (await filesystem.readText("/index")) === replacementText(REPLACEMENT_ROUNDS),
    "The last replacement is missing",
  )
}

/** The names in an OPFS directory, sorted, with a trailing slash on directories. */
async function entryNames(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = []
  for await (const { kind, name } of listed(dir)) {
    names.push(kind === "directory" ? `${name}/` : name)
  }
  names.sort()
  return names
}

type VolumeDamage = (volume: FileSystemDirectoryHandle) => Promise<unknown>

/**
 * Damage to an OPFS diskfs volume that `openVolume` must refuse, with the verdict it reports,
 * rather than formatting over a damaged directory.
 */
function damagedVolumeCases(): readonly WorkspaceCase[] {
  const table: readonly (readonly [
    string,
    VolumeDamage,
    (name: string) => RegExp,
    readonly [string, (error: unknown) => error is Error],
  ])[] = [
    [
      "a diskfs meta entry of the wrong kind",
      async (volume) => {
        await volume.removeEntry("meta")
        await volume.getDirectoryHandle("meta", { create: true })
      },
      () => /type|mismatch|directory|file|meta/i,
      ["an I/O error", isPlainEio],
    ],
    [
      "diskfs extents without their meta file",
      (volume) => volume.removeEntry("meta"),
      (name) =>
        new RegExp(
          `OPFS diskfs volume "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" has extent files but no "meta" file`,
        ),
      [VfsErrorCode.CorruptDisk, isCorruptDisk],
    ],
  ]
  return table.map(([what, damage, pattern, [verdict, isVerdict]]) => ({
    label: `reports ${what} as ${verdict}`,
    workspaces: 1,
    async run(open, _physical, workspace) {
      const first = await open(0)
      await first.writeFile("/kept.txt", "kept")
      await first.dispose()
      const name = workspace(0)
      const volume = await opfsVolumeDirectory(name)
      check(volume, `No OPFS volume for ${name}`)
      await afterHandoff(
        () => opfsVolumeDirectory(name),
        async (found) => found && damage(found),
      )
      const before = await entryNames(volume)
      const refused: unknown = await open(0).then(
        (filesystem) => filesystem.dispose().then(() => undefined),
        (error: unknown) => error,
      )
      check(refused !== undefined, `A volume with ${what} mounted`)
      check(
        isVerdict(refused),
        `Expected ${verdict} for ${what}, got ${refused instanceof Error ? `${refused.name}: ${refused.message}` : typeof refused}`,
      )
      check(pattern(name).test(refused.message), `Wrong damaged-volume reason: ${refused.message}`)
      const after = await entryNames(volume)
      check(after.join() === before.join(), `The refusal changed the volume: ${after.join()}`)
    },
  }))
}

const PEER_COUNT = 8
// Each writable catalog mount spawns one transient catalog durability-proof worker and one isolated volume worker.
const WORKERS_PER_CATALOG_MOUNT = 2

/** Enough for a create in WebKit to find every handle held, mostly by a stopping I/O Worker. */
const CREATE_ROUNDS = 5
const CREATES_TOGETHER = 2

/** Create several workspaces at once, fail with every refusal, and remove what was created. */
async function createTogether(api: WorkspacesApi): Promise<void> {
  const results = await Promise.allSettled(
    Array.from({ length: CREATES_TOGETHER }, (_, index) => api.create({ name: `peer-${index}` })),
  )
  const refusals: string[] = []
  for (const result of results) {
    if (result.status === "fulfilled") await api.remove(result.value.id)
    else refusals.push(String(result.reason))
  }
  check(refusals.length === 0, `Creating workspaces together failed: ${refusals.join("; ")}`)
}

async function mountOpfsPeers(worker: string | URL, ids: readonly string[]): Promise<void> {
  let launches = 0
  const fs = new SharedFilesystem({
    worker: () => new Worker(worker, { type: "module" }),
    opfsIo: () => {
      launches++
      return new Worker(new URL("#opfs-io", new URL(worker, location.href)), { type: "module" })
    },
  })
  try {
    await fs.ready()
    const mount = (workspace: string) =>
      fs.mounts.mount({ type: "diskfs", at: `/${workspace}`, workspace, createMountPoint: true })
    const pair = await Promise.all(ids.slice(0, 2).map(mount))
    await Promise.all(ids.slice(0, 2).map((id) => fs.writeFileDurable(`/${id}/peer`, "initial")))
    const pairExpected = pair.length * WORKERS_PER_CATALOG_MOUNT
    check(
      launches === pairExpected,
      `Expected ${pairExpected} page workers for ${pair.length} catalog mounts, got ${launches}`,
    )
    await Promise.all(ids.slice(2).map(mount))
    const allExpected = ids.length * WORKERS_PER_CATALOG_MOUNT
    check(
      launches === allExpected,
      `Expected ${allExpected} page workers for ${ids.length} catalog mounts, got ${launches}`,
    )
    await Promise.all(
      ids.map((id) => fs.host.writeFile(`/${id}/peer`, textEncoder.encode(id), { durable: false })),
    )
    await fs.mounts.unmount(pair[0]!.id)
    await fs.sync()
    await mount(ids[0]!)
    for (const id of ids) check((await fs.readText(`/${id}/peer`)) === id, "A peer write was lost")
  } finally {
    await fs.dispose()
  }
}

/**
 * Remove a catalog workspace as soon as the runtime holding handles on several of its extents is
 * disposed. Disposal proves the I/O Worker exited; the browser may still be releasing its handles
 * on its storage thread, which the removal waits out.
 */
async function removeAfterDispose(worker: string | URL): Promise<void> {
  const api = createOpfsWorkspacesApi({
    opfsSource: { worker },
  })
  const info = await api.create({ name: "remove-after-dispose" })
  try {
    const fs = new SharedFilesystem({
      worker: () => new Worker(worker, { type: "module" }),
      opfsIo: () =>
        new Worker(new URL("#opfs-io", new URL(worker, location.href)), { type: "module" }),
    })
    await fs.ready()
    await fs.mounts.mount({ type: "diskfs", at: "/w", workspace: info.id, createMountPoint: true })
    for (let file = 0; file < SPREAD_FILES; file++)
      await fs.writeFile(`/w/spread-${file}.bin`, spreadBytes(file))
    await fs.sync()
    await fs.dispose()
    await api.remove(info.id)
    check(
      !(await opfsVolumeDirectory(info.id)),
      "Removal right after disposal left the volume directory",
    )
  } finally {
    await removeOpfsDirectoryEntry(info.id).catch(() => {})
  }
}

const workspaceCases: readonly WorkspaceCase[] = [
  {
    label: "removes a workspace right after the runtime holding its extents disposes",
    workspaces: 0,
    async run(_open, _measure, _workspace, fixture) {
      await removeAfterDispose(fixture(0).filesystemWorkerURL)
    },
  },
  {
    label: "racing catalog mounts with two then eight isolated volumes",
    workspaces: 0,
    async run(_open, _measure, _workspace, fixture) {
      const api = createOpfsWorkspacesApi({
        opfsSource: { worker: fixture(0).filesystemWorkerURL },
      })
      const created: string[] = []
      try {
        for (let i = 0; i < PEER_COUNT; i++) {
          const info = await api.create({ name: `peer-${i}` })
          created.push(info.id)
        }
        await mountOpfsPeers(fixture(0).filesystemWorkerURL, created)
      } finally {
        for (const id of created) await api.remove(id).catch(() => {})
      }
    },
  },
  {
    label: "workspaces created together wait for each other's handles",
    workspaces: 0,
    async run(_open, _measure, _workspace, fixture) {
      const api = createOpfsWorkspacesApi({
        opfsSource: { worker: fixture(0).filesystemWorkerURL },
      })
      for (let round = 0; round < CREATE_ROUNDS; round++) await createTogether(api)
    },
  },
  {
    label: "full handle pool closes while a peer has a volatile write",
    workspaces: 2,
    async run(open, _measure, _workspace, fixture) {
      await withFixtureDisk(fixture(0), async (disk) => {
        for (let extent = 0; extent < DEFAULT_RUNTIME_OPFS_HANDLES - 1; extent++) {
          await disk.provisionExtent(extent)
        }
        const peer = await open(1)
        await peer.host.writeFile("/pending", textEncoder.encode("kept"), { durable: false })
        await disk.close()
        await peer.sync()
        await peer.dispose()
      })
      const reopened = await open(1)
      check(
        (await reopened.readText("/pending")) === "kept",
        "Closing the full pool lost the peer write",
      )
    },
  },
  ...damagedVolumeCases(),
  {
    label: "reports UNSUPPORTED_FORMAT when opening a future diskfs format",
    workspaces: 1,
    async run(_open, _measure, _workspace, fixture) {
      const disk = fixture(0)
      await seedSuperblock(disk, majorVersion(FUTURE_FORMAT))
      await expectStartupError(
        disk,
        expectUnsupported(`Unsupported diskfs major version: ${FUTURE_FORMAT}`),
      )
    },
  },
  {
    label: "reports a reserved diskfs major version as CORRUPT_DISK, never UNSUPPORTED_FORMAT",
    workspaces: 1,
    async run(_open, _measure, _workspace, fixture) {
      const disk = fixture(0)
      await seedSuperblock(disk, majorVersion(0))
      await expectStartupError(disk, expectCorrupt("Superblock major version 0 is reserved"))
    },
  },
  {
    label: "reports a future diskfs format with a damaged v1 invariant as CORRUPT_DISK",
    workspaces: 1,
    async run(_open, _measure, _workspace, fixture) {
      const disk = fixture(0)
      await seedSuperblock(disk, (view) => {
        majorVersion(FUTURE_FORMAT)(view)
        view.setUint32(12, 128, true)
        view.setUint8(100, 1)
      })
      await expectStartupError(disk, expectCorrupt("Superblock header length is 128, not 96"))
    },
  },
  {
    label: "refuses removing a catalog workspace whose superblock uses a newer diskfs format",
    workspaces: 0,
    async run(_open, _measure, _workspace, fixture) {
      const api = createOpfsWorkspacesApi({
        opfsSource: { worker: fixture(0).filesystemWorkerURL },
      })
      const info = await api.create({ name: "future-remove" })
      try {
        await seedSuperblock(
          { workspace: info.id, filesystemWorkerURL: fixture(0).filesystemWorkerURL },
          majorVersion(FUTURE_FORMAT),
          false,
        )
        const refusal = await api.remove(info.id).then(
          () => undefined,
          (error: unknown) => error,
        )
        check(
          (refusal as { code?: unknown } | undefined)?.code === VfsErrorCode.UnsupportedFormat,
          `Removing a newer-format OPFS workspace reported ${String(refusal)}`,
        )
        const stillListed = await api.inspect(info.id)
        check(stillListed.id === info.id, "Refused removal hid the workspace row")
      } finally {
        await removeOpfsDirectoryEntry(info.id).catch(() => {})
      }
    },
  },
  {
    label: "root starts through native channels after MessageChannel is replaced",
    workspaces: 1,
    async run(open) {
      const native = globalThis.MessageChannel
      Reflect.set(
        globalThis,
        "MessageChannel",
        class {
          constructor() {
            throw new Error("replacement MessageChannel used to start the OPFS root")
          }
        },
      )
      try {
        const filesystem = await open(0)
        await filesystem.writeFileDurable("/note", textEncoder.encode("native OPFS transport"))
        check((await filesystem.readText("/note")) === "native OPFS transport", "OPFS read failed")
      } finally {
        globalThis.MessageChannel = native
      }
    },
  },
  {
    label: "diskfs commit survives a full kernel Worker restart",
    workspaces: 1,
    async run(open) {
      const first = await open(0)
      await first.mkdirp("/home/user")
      await first.writeFile("/home/user/notes.txt", "persisted")
      await first.writeFileDurable("/home/user/durable.bin", new Uint8Array([1, 2, 3, 4]))
      await first.dispose()
      const second = await open(0)
      check(
        (await second.readText("/home/user/notes.txt")) === "persisted",
        "Committed text did not survive restart",
      )
      const durable = await second.readFile("/home/user/durable.bin")
      check(durable?.join(",") === "1,2,3,4", "Durable bytes did not survive restart")
      await second.dispose()
    },
  },
  {
    label: "rename over a file never hides it from concurrent readers",
    workspaces: 1,
    async run(open) {
      await raceReplacements(await open(0))
    },
  },
  {
    label: "independent workspaces never observe each other's files",
    workspaces: 2,
    async run(open) {
      const left = await open(0)
      await left.writeFile("/only-left.txt", textEncoder.encode("left"))
      await left.dispose()
      const right = await open(1)
      check(
        (await right.stat("/only-left.txt")) === undefined,
        "A second workspace observed the first",
      )
      await right.writeFile("/only-right.txt", "right")
      await right.dispose()
      const reopened = await open(0)
      check((await reopened.stat("/only-right.txt")) === undefined, "Workspaces shared a namespace")
      check((await reopened.readText("/only-left.txt")) === "left", "Left workspace lost data")
      await reopened.dispose()
    },
  },
  {
    label: "diskfs physical size stays bounded under overwrite and delete churn",
    workspaces: 1,
    async run(open, physical) {
      const live = CHURN_FILES * CHURN_FILE_BYTES
      const bound = 3 * live + Math.max(live, 8 * MIB) + 4 * MIB
      const sizes: number[] = []
      for (let session = 0; session < CHURN_SESSIONS; session++) {
        const filesystem = await open(0)
        await filesystem.mkdirp("/churn")
        for (let round = 0; round < CHURN_ROUNDS_PER_SESSION; round++) {
          const generation = session * CHURN_ROUNDS_PER_SESSION + round
          await churnRound(filesystem, generation)
        }
        await verifyChurn(filesystem, (session + 1) * CHURN_ROUNDS_PER_SESSION - 1)
        await filesystem.dispose()
        sizes.push(await physical(0))
      }
      const written = CHURN_SESSIONS * CHURN_ROUNDS_PER_SESSION * live
      const peak = Math.max(...sizes)
      check(
        peak <= bound,
        `Physical size grew to ${peak} B (sessions: ${sizes.join(", ")}) for ${live} B live ` +
          `after ${written} B written; bound ${bound} B`,
      )
      const reopened = await open(0)
      await verifyChurn(reopened, CHURN_SESSIONS * CHURN_ROUNDS_PER_SESSION - 1)
      await reopened.dispose()
    },
  },
  {
    label: "a new owner opens while the last owner's extent handles are still closing",
    workspaces: 1,
    async run(open) {
      const first = await open(0)
      await first.writeFile("/handoff.txt", "kept")
      await first.dispose()
      const channel = new BroadcastChannel(`waffle-extent-contention-${crypto.randomUUID()}`)
      try {
        const refusal = firstMessage<ExtentRefusal>(channel, 30_000)
        const second = await open(0, (source) =>
          instrumentWorker(source, extentContentionProbe(channel.name)),
        )
        check(await refusal, "The new owner opened without being refused a held extent")
        check((await second.readText("/handoff.txt")) === "kept", "Handoff lost committed data")
        await second.dispose()
      } finally {
        channel.close()
      }
    },
  },
  {
    label: "complete-file Uint8Array publish and statMany persist across reopen",
    workspaces: 1,
    run: completePublishAndStatMany,
  },
  {
    label: "dispose with handles open on several extents frees the workspace for the next owner",
    workspaces: 1,
    run: disposeReleasesEveryExtent,
  },
  {
    label: "a remount waits for the closing owner's OPFS I/O Worker to stop",
    workspaces: 1,
    run: remountAfterOpfsExit,
  },
  {
    label: "a hidden page parks its workspace, resumes in place, and is superseded by a writer",
    workspaces: 1,
    run: parkAndReattach,
  },
  {
    label: "a page hidden while a guest writes parks, and the next owner takes the workspace",
    workspaces: 1,
    run: parkWhileGuestWrites,
  },
  {
    label: "storage removed under a live runtime is storage-lost, never a silent checkpoint",
    workspaces: 1,
    run: storageRemovedUnderLiveRuntime,
  },
  {
    label:
      "clearing all site data under a live runtime is storage-lost and leaves the site's OPFS working",
    workspaces: 1,
    profileOnDisk: true,
    requiresClear: true,
    run: clearAllUnderLiveRuntime,
  },
  {
    label:
      "a create through a handle from before clearing all site data is STORAGE_RESTART_REQUIRED",
    workspaces: 1,
    profileOnDisk: true,
    requiresClear: true,
    run: staleCreateAfterClearAll,
  },
  {
    label: "clearing all site data while a volume removal waits leaves OPFS working in a new page",
    workspaces: 1,
    profileOnDisk: true,
    run: (_open, _physical, workspace) =>
      clearWhileVolumeRemovalWaits(workspace(0), removeOpfsVolumeDirectory),
  },
  {
    label: "clearing all site data while an extent reclaim waits leaves OPFS working in a new page",
    workspaces: 1,
    profileOnDisk: true,
    run: (_open, _physical, workspace) => clearWhileExtentReclaimWaits(workspace(0)),
  },
  {
    label: "clearing all site data before a lookup of the storage root leaves OPFS working",
    workspaces: 1,
    profileOnDisk: true,
    requiresClear: true,
    run: (_open, _physical, workspace) => clearAtEveryLookup(workspace(0)),
  },
  {
    label: "a clear that a new page followed asks for no second clear",
    workspaces: 1,
    profileOnDisk: true,
    requiresClear: true,
    run: (_open, _physical, workspace) => clearUnderNewPage(workspace(0)),
  },
  {
    label: "candidate cleanup after a clear preserves a new page's files and storage root",
    workspaces: 1,
    profileOnDisk: true,
    requiresClear: true,
    run: (_open, _physical, workspace) => clearBeforeCleanup(workspace(0)),
  },
  {
    label: "a second clear during diagnosis preserves the new page's files and storage root",
    workspaces: 1,
    profileOnDisk: true,
    requiresClear: true,
    run: (_open, _physical, workspace) => clearDuringDiagnosis(workspace(0)),
  },
]

/** A page lifecycle the case drives, standing in for the document's visibility. */
class DrivenPage implements PageLifecycleSource {
  private listener: ((signal: PageSignal) => void) | undefined
  private hiddenNow = false
  listen(listener: (signal: PageSignal) => void): void {
    this.listener = listener
  }
  hidden(): boolean {
    return this.hiddenNow
  }
  emit(signal: PageSignal): void {
    if (signal === PageSignal.Hidden || signal === PageSignal.Visible)
      this.hiddenNow = signal === PageSignal.Hidden
    this.listener?.(signal)
  }
}

function parkedState(filesystem: SharedFilesystem, parked: boolean): Promise<void> {
  if ((filesystem.state.parked ?? false) === parked) return Promise.resolve()
  const seen = Promise.withResolvers<void>()
  filesystem.onStateChange = (state) => {
    if (state.status !== "ready")
      seen.reject(state.error ?? new Error(`Filesystem ${state.status}`))
    if ((state.parked ?? false) === parked) seen.resolve()
  }
  return seen.promise
}

async function workspaceLockFree(workspace: string): Promise<boolean> {
  const { held = [] } = await navigator.locks.query()
  return !held.some((lock) => lock.name === workspaceLockName(workspace))
}

async function parkAndReattach(
  open: OpenWorkspace,
  _physical: (index: number) => Promise<number>,
  workspace: (index: number) => string,
): Promise<void> {
  const page = new DrivenPage()
  const parking = { lifecycle: new PageLifecycle(page), park: StorageParkPolicy.Hidden }
  const first = await open(0, undefined, parking)
  await first.writeFile("/before.txt", "kept")
  check(!(await workspaceLockFree(workspace(0))), "The open workspace's lock was free")

  page.emit(PageSignal.Hidden)
  await parkedState(first, true)
  check(await workspaceLockFree(workspace(0)), "A parked workspace kept its lock")
  const late = first.writeFile("/late.txt", "late")
  page.emit(PageSignal.Visible)
  await parkedState(first, false)
  await late
  check((await first.readText("/before.txt")) === "kept", "Reattach lost committed data")
  check((await first.readText("/late.txt")) === "late", "A write held while parked was lost")

  page.emit(PageSignal.Hidden)
  await parkedState(first, true)
  const second = await open(0)
  check((await second.readText("/late.txt")) === "late", "The next owner missed the park commit")
  await second.writeFile("/second.txt", "second")
  await second.dispose()
  const lost = Promise.withResolvers<OwnerLoss>()
  first.onOwnershipLost = lost.resolve
  page.emit(PageSignal.Visible)
  const loss = await lost.promise
  check(loss.reason === OwnerLossReason.Superseded, `Reattach reported ${loss.reason}`)
  await first.dispose().catch(() => {})
  check(await workspaceLockFree(workspace(0)), "A superseded owner kept the lock")
}

/** Writes the guest finishes before each hide, so the volume has work under way. */
const GUEST_WRITES = 50

/**
 * A guest process writes without a pause while its page is hidden. The park still succeeds without
 * the page hiding again, the guest carries on in place when the page returns, and after the next
 * hide another owner opens the workspace and finds the guest's files.
 */
async function parkWhileGuestWrites(
  open: OpenWorkspace,
  _physical: (index: number) => Promise<number>,
  workspace: (index: number) => string,
): Promise<void> {
  const page = new DrivenPage()
  const first = await open(0, undefined, {
    lifecycle: new PageLifecycle(page),
    park: StorageParkPolicy.Hidden,
  })
  const guest = startGuestWriter(first.fork())
  try {
    await guest.writes(GUEST_WRITES)
    page.emit(PageSignal.Hidden)
    await parkedState(first, true)
    check(await workspaceLockFree(workspace(0)), "A parked workspace kept its lock")

    page.emit(PageSignal.Visible)
    await parkedState(first, false)
    await guest.writes(GUEST_WRITES)
    page.emit(PageSignal.Hidden)
    await parkedState(first, true)
    const second = await open(0)
    const { path, text } = guest.firstFile
    check((await second.readText(path)) === text, "The next owner missed the guest's writes")
    await second.writeFile("/second.txt", "second")
    await second.dispose()
  } finally {
    await guest.stop()
  }
  await first.dispose().catch(() => {})
  check(await workspaceLockFree(workspace(0)), "The hidden owner kept the lock")
}

/**
 * Remove the workspace's volume directory while its runtime holds it open. Answers false when the
 * engine refuses, as Chromium, Firefox and WebKit do while a sync handle is open under it.
 */
async function removeLiveVolume(workspace: string): Promise<boolean> {
  const disks = (await disksDirectory())!
  try {
    await disks.removeEntry(workspace, { recursive: true })
    return true
  } catch (error) {
    const name = error instanceof DOMException ? error.name : String(error)
    check(name === "NoModificationAllowedError", `Removing a live volume failed with ${name}`)
    return false
  }
}

/**
 * The volume's storage goes away under a live runtime, by a removal the engine allows or by Clear
 * site data where the runner can drive it: the next checkpoint fails and the page hears
 * `storage-lost`. Where neither can happen, the refused removal leaves the runtime working.
 */
async function storageRemovedUnderLiveRuntime(
  open: OpenWorkspace,
  _physical: (index: number) => Promise<number>,
  workspace: (index: number) => string,
): Promise<void> {
  const filesystem = await open(0)
  await filesystem.writeFile("/before.txt", "kept")
  await filesystem.sync()
  const losses: OwnerLoss[] = []
  const lost = Promise.withResolvers<OwnerLoss>()
  filesystem.onOwnershipLost = (loss) => {
    losses.push(loss)
    lost.resolve(loss)
  }
  const gone =
    (await removeLiveVolume(workspace(0))) || (await clearSiteData(ClearStorageTypes.FileSystems))
  await filesystem.writeFile("/after.txt", "after").catch(() => {})
  const synced = await filesystem.sync().then(
    () => undefined,
    (error: unknown) => error,
  )
  if (!gone) {
    check(synced === undefined, `A checkpoint on untouched storage failed: ${String(synced)}`)
    check((await filesystem.readText("/after.txt")) === "after", "A write was lost")
    check(losses.length === 0, `Untouched storage reported ${losses[0]?.reason}`)
    return
  }
  check(
    synced instanceof VfsOwnerLostError,
    `A checkpoint into removed storage gave ${String(synced)}`,
  )
  const loss = await lost.promise
  check(loss.reason === OwnerLossReason.StorageLost, `Removed storage reported ${loss.reason}`)
  check(losses.length === 1, `The loss was reported ${losses.length} times`)
}

/** Files written after a clear: more than the handle cap keeps open, so new extents are opened. */
const CLEARED_WRITES = 24
const CLEARED_WRITE_BYTES = 256 * 1024

/**
 * Clear every storage type under a live runtime, then keep writing as a busy page does: each new
 * extent it would open is checked first, so the runtime hears `storage-lost` and never creates
 * through its old handles, which in Chromium breaks the site's OPFS until it is cleared again.
 * The site's next directory create then succeeds. Reopening in this page is not the check:
 * Chromium splits Web Locks between contexts from before and after the clear, so a runtime this
 * page starts cannot see its own Workers' lifetime locks. A reloaded page has no such split.
 */
async function clearAllUnderLiveRuntime(open: OpenWorkspace): Promise<void> {
  const filesystem = await open(0)
  await filesystem.writeFile("/before.txt", "kept")
  await filesystem.sync()
  const lost = Promise.withResolvers<OwnerLoss>()
  filesystem.onOwnershipLost = (loss) => lost.resolve(loss)
  await clearAll()
  const bytes = new Uint8Array(CLEARED_WRITE_BYTES).fill(1)
  for (let file = 0; file < CLEARED_WRITES; file++) {
    await filesystem.writeFile(`/after-${file}.bin`, bytes).catch(() => {})
  }
  const synced = await filesystem.sync().then(
    () => undefined,
    (error: unknown) => error,
  )
  check(synced instanceof VfsOwnerLostError, `A checkpoint after the clear gave ${String(synced)}`)
  const loss = await lost.promise
  check(loss.reason === OwnerLossReason.StorageLost, `The clear reported ${loss.reason}`)
  await filesystem.dispose().catch(() => {})

  const created = await createDisksRoot()
  check(created === "created", `The site's OPFS broke after the clear: ${created}`)
}

/** Whether the site can still create a directory: "created", or the browser's error. */
async function createDisksRoot(): Promise<string> {
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true }).then(
    () => "created",
    (error: unknown) => String(error),
  )
}

/**
 * Chromium's recipe for a broken origin: one create through a handle from before clearing every
 * storage type, as a closing page's Worker can make. Every directory create in the origin then
 * fails `InvalidStateError` until the site is cleared again, and opening a workspace says so with
 * `STORAGE_RESTART_REQUIRED` instead of a retryable failure. A second clear repairs the site.
 */
async function staleCreateAfterClearAll(
  open: OpenWorkspace,
  _physical: (index: number) => Promise<number>,
  workspace: (index: number) => string,
): Promise<void> {
  await breakSite(workspace(0))

  const error: unknown = await open(0).catch((reason: unknown) => reason)
  check(
    error instanceof VfsError &&
      error.code === VfsErrorCode.StorageRestartRequired &&
      error.detail?.name === "InvalidStateError",
    `Expected STORAGE_RESTART_REQUIRED with the browser's InvalidStateError, got ${String(error)}`,
  )

  await clearAll()
  const created = await createDisksRoot()
  check(created === "created", `The site's OPFS stayed broken after a second clear: ${created}`)
}

const CHURN_FILES = 32
const CHURN_FILE_BYTES = 128 * 1024
const CHURN_SESSIONS = 4
const CHURN_ROUNDS_PER_SESSION = 4

function churnBytes(file: number, generation: number): Uint8Array {
  const bytes = new Uint8Array(CHURN_FILE_BYTES)
  const view = new DataView(bytes.buffer)
  for (let offset = 0; offset < bytes.byteLength; offset += 4) {
    view.setUint32(offset, (generation * 0x9e3779b1 + file * 0x85ebca6b + offset) >>> 0, true)
  }
  return bytes
}

async function churnRound(filesystem: SharedFilesystem, generation: number): Promise<void> {
  for (let file = 0; file < CHURN_FILES; file++) {
    const previous = `/churn/f${file}-${generation - 1}`
    if (file % 4 === 0) await filesystem.remove(previous)
    const name = file % 4 === 0 ? `/churn/f${file}-${generation}` : `/churn/f${file}`
    await filesystem.writeFile(name, churnBytes(file, generation))
  }
  await filesystem.sync()
}

async function verifyChurn(filesystem: SharedFilesystem, generation: number): Promise<void> {
  for (let file = 0; file < CHURN_FILES; file++) {
    const name = file % 4 === 0 ? `/churn/f${file}-${generation}` : `/churn/f${file}`
    const bytes = await filesystem.readFile(name)
    const expected = churnBytes(file, generation)
    check(
      bytes !== undefined && bytes.byteLength === expected.byteLength,
      `${name} is missing or truncated after churn`,
    )
    check(
      bytes.every((byte, index) => byte === expected[index]),
      `${name} lost its latest content after churn`,
    )
  }
  const listed = await filesystem.listFiles("/churn")
  check(listed.length === CHURN_FILES, `Expected ${CHURN_FILES} live files, found ${listed.length}`)
}

/** The storage Worker's answer to a list request: every case's label, and which need a disk profile. */
export function listStorageTests(opfs: readonly BrowserStorageTest[]): ListedTests {
  return {
    tests: { opfs: opfs.map((test) => test.label) },
    profileOnDisk: opfs.filter((test) => test.profileOnDisk).map((test) => test.label),
  }
}

/** OPFS-backed diskfs cases. Pass the consumer-owned kernel Worker URL to include them. */
export function opfsStorageTests(
  filesystemWorkerURL?: string | URL,
  allocation?: StorageAllocationHooks,
  canClear = false,
): BrowserStorageTest[] {
  if (filesystemWorkerURL === undefined) return []
  const cases = workspaceCases.filter((test) => canClear || !test.requiresClear)
  return cases.map(({ label, workspaces, profileOnDisk, run }) => ({
    label: `OPFS ${label}`,
    profileOnDisk: profileOnDisk === true,
    async run() {
      const base = allocation?.name() ?? `${OPFS_TEST_PREFIX}${crypto.randomUUID()}`
      const opened: SharedFilesystem[] = []
      const names: string[] = []
      for (let index = 0; index < workspaces; index++) {
        const workspace = encodeOpfsDirectory(`${base}-${index}`)
        await allocation?.allocate({ kind: "opfs-directory", name: workspace })
        names.push(workspace)
      }
      const workspace = (index: number) => {
        const name = names[index]
        check(name !== undefined, `Case used unallocated workspace ${index}`)
        return name
      }
      const workerURLs: string[] = []
      const open: OpenWorkspace = async (index, wrap, parking) => {
        const name = workspace(index)
        let worker = filesystemWorkerURL
        if (wrap) {
          const urls = wrap(filesystemWorkerURL)
          workerURLs.push(...urls)
          worker = urls[0]!
        }
        const filesystem = new SharedFilesystem(
          {
            storage: "opfs",
            name,
            worker,
            workspaceOwnership: {
              handoffTimeoutMs: HARNESS_HANDOFF_MS,
              ...(parking ? { park: parking.park } : {}),
            },
          },
          undefined,
          undefined,
          false,
          parking?.lifecycle,
        )
        opened.push(filesystem)
        await filesystem.ready()
        return filesystem
      }
      const measure = (index: number) => physicalBytes(workspace(index))
      const fixture = (index: number): WorkspaceFixture => ({
        workspace: names[index] ?? `${base}-${index}`,
        filesystemWorkerURL,
      })
      await withStorageCleanup(
        () => run(open, measure, workspace, fixture),
        async () => {
          for (const filesystem of opened) await filesystem.dispose().catch(() => {})
          for (const url of workerURLs) URL.revokeObjectURL(url)
          for (const name of names) await removeOpfsDirectoryEntry(name)
        },
      )
    },
  }))
}
