import { SharedFilesystem } from "../browser/shared-fs.js"
import { EEXIST, EROFS } from "../core/control/errno.js"
import type { RootedFilesystem } from "../index.js"
import { createRuntime } from "../runtime.js"
import { fsErrno } from "../vfs/runtime-bridge.js"

const BASE_WORKERS = {
  preview1: "/preview1-worker.js",
  notification: "/notification-worker.js",
  processOwner: "/process-owner-worker.js",
  opfsIo: () => new Worker("/opfs-io-worker.js", { type: "module" }),
} as const

const TZIF_MAGIC = [0x54, 0x5a, 0x69, 0x66] as const

interface SplitWorkerStats {
  readonly workerRequests: number
  readonly blobsRequests: number
  readonly blobsChunkName: string
}

interface TimezoneBrowserReport {
  readonly timezone: string
  readonly blobsChunkName: string
  readonly blobsBeforeRead: number
  readonly blobsAfterRead: number
  readonly tokyoLen: number
  readonly nyLen: number
  readonly violations: readonly string[]
}

function workersForEngine(engine: string) {
  return {
    ...BASE_WORKERS,
    fs: `/split/${engine}/fs-worker.js`,
  } as const
}

async function resetSplitStats(engine: string): Promise<void> {
  const res = await fetch(`/split/${engine}/reset`, { cache: "no-store" })
  if (!res.ok) throw new Error(`reset split stats failed: ${res.status}`)
}

async function readSplitStats(engine: string): Promise<SplitWorkerStats> {
  const res = await fetch(`/split/${engine}/stats.json`, { cache: "no-store" })
  if (!res.ok) throw new Error(`read split stats failed: ${res.status}`)
  return (await res.json()) as SplitWorkerStats
}

function hasTzifMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === TZIF_MAGIC[0] &&
    bytes[1] === TZIF_MAGIC[1] &&
    bytes[2] === TZIF_MAGIC[2] &&
    bytes[3] === TZIF_MAGIC[3]
  )
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let i = 0; i < left.byteLength; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

async function captureErrno(action: () => Promise<unknown>): Promise<number | undefined> {
  try {
    await action()
    return undefined
  } catch (err) {
    return fsErrno(err)
  }
}

async function checkSimultaneousSharedFilesystems(
  engine: string,
  violations: string[],
): Promise<{ readonly tokyoLen: number; readonly nyLen: number }> {
  const fsWorker = workersForEngine(engine).fs
  const fsTokyo = new SharedFilesystem({
    storage: "memory",
    timezone: "Asia/Tokyo",
    worker: fsWorker,
  })
  const fsNy = new SharedFilesystem({
    storage: "memory",
    timezone: "America/New_York",
    worker: fsWorker,
  })
  try {
    await Promise.all([fsTokyo.ready(), fsNy.ready()])
    if (fsTokyo.timezone !== "Asia/Tokyo") violations.push(`fsTokyo.timezone=${fsTokyo.timezone}`)
    if (fsNy.timezone !== "America/New_York") violations.push(`fsNy.timezone=${fsNy.timezone}`)

    const [resolvedTokyo, resolvedNy] = await Promise.all([
      fsTokyo.resolvePath("/etc/localtime"),
      fsNy.resolvePath("/etc/localtime"),
    ])
    if (
      resolvedTokyo?.kind !== "symlink" ||
      resolvedTokyo.target !== "/usr/share/zoneinfo/Asia/Tokyo"
    ) {
      violations.push(`unexpected fsTokyo localtime: ${JSON.stringify(resolvedTokyo)}`)
    }
    if (
      resolvedNy?.kind !== "symlink" ||
      resolvedNy.target !== "/usr/share/zoneinfo/America/New_York"
    ) {
      violations.push(`unexpected fsNy localtime: ${JSON.stringify(resolvedNy)}`)
    }

    const [tokyoBytes, nyBytes] = await Promise.all([
      fsTokyo.readFile("/etc/localtime"),
      fsNy.readFile("/etc/localtime"),
    ])
    if (!tokyoBytes || !hasTzifMagic(tokyoBytes)) {
      violations.push("fsTokyo /etc/localtime missing TZif magic")
    }
    if (!nyBytes || !hasTzifMagic(nyBytes)) {
      violations.push("fsNy /etc/localtime missing TZif magic")
    }
    if (tokyoBytes && nyBytes && bytesEqual(tokyoBytes, nyBytes)) {
      violations.push("Tokyo and New York TZif bytes collided")
    }
    return { tokyoLen: tokyoBytes?.byteLength ?? 0, nyLen: nyBytes?.byteLength ?? 0 }
  } finally {
    await Promise.all([fsTokyo.dispose(), fsNy.dispose()])
  }
}

async function checkPhysicalEtcOverride(
  runtime: ReturnType<typeof createRuntime>,
  viaZoneinfo: Uint8Array | undefined,
  violations: string[],
): Promise<void> {
  await runtime.filesystem.mkdirp("/etc")
  const root = await runtime.filesystem.root("/")
  try {
    const symlinkErr = await captureErrno(() =>
      root.symlink("/usr/share/zoneinfo/UTC", "etc/localtime"),
    )
    if (symlinkErr !== EEXIST) {
      violations.push(`symlink(/etc/localtime) returned errno=${symlinkErr}`)
    }
    const unlinkVirtualErr = await captureErrno(() => root.unlink("etc/localtime"))
    if (unlinkVirtualErr !== EROFS) {
      violations.push(`unlink(virtual /etc/localtime) returned errno=${unlinkVirtualErr}`)
    }
    const londonBytes = await runtime.filesystem.readFile("/usr/share/zoneinfo/Europe/London")
    if (!londonBytes) {
      violations.push("missing /usr/share/zoneinfo/Europe/London")
      return
    }
    await runtime.filesystem.writeFile("/etc/prepared-tz", londonBytes)
    await root.rename("etc/prepared-tz", "etc/localtime")
    const overridden = await runtime.filesystem.readFile("/etc/localtime")
    if (!overridden || !bytesEqual(overridden, londonBytes)) {
      violations.push("atomic rename override at /etc/localtime did not take effect")
    }
    const removed = await root.unlink("etc/localtime")
    if (!removed) violations.push("unlink of physical /etc/localtime returned false")
    const restored = await runtime.filesystem.readFile("/etc/localtime")
    if (!restored || !viaZoneinfo || !bytesEqual(restored, viaZoneinfo)) {
      violations.push("unlink of physical /etc/localtime did not restore virtual fallback")
    }
  } finally {
    await root.close()
  }
}

async function checkMetadataWalks(
  runtime: ReturnType<typeof createRuntime>,
  timezone: string,
  violations: string[],
): Promise<void> {
  const etcStat = await runtime.filesystem.stat("/etc")
  if (etcStat !== undefined) {
    violations.push(`bare root materialized /etc: ${JSON.stringify(etcStat)}`)
  }
  const zoneRoot = await runtime.filesystem.lookup("/usr/share/zoneinfo")
  if (zoneRoot?.kind !== "dir" || !zoneRoot.children.has("America")) {
    violations.push("missing /usr/share/zoneinfo/America during metadata walk")
  }
  const nyStat = await runtime.filesystem.stat("/usr/share/zoneinfo/America/New_York")
  if (!nyStat || nyStat.kind !== "file" || nyStat.size <= 0n) {
    violations.push(`unexpected stat(/usr/share/zoneinfo/America/New_York): ${nyStat?.kind}`)
  }
  const wrongCase = await runtime.filesystem.stat("/usr/share/zoneinfo/america/new_york")
  if (wrongCase !== undefined) {
    violations.push("wrong-case zoneinfo lookup unexpectedly succeeded")
  }
  const resolved = await runtime.filesystem.resolvePath("/etc/localtime")
  const expectedTarget = `/usr/share/zoneinfo/${timezone}`
  if (resolved?.kind !== "symlink" || resolved.target !== expectedTarget) {
    violations.push(`bare resolvePath(/etc/localtime) got ${JSON.stringify(resolved)}`)
  }
  const followedStat = await runtime.filesystem.stat("/etc/localtime", { follow: true })
  if (!followedStat || followedStat.kind !== "file" || followedStat.size <= 0n) {
    violations.push(`unexpected stat(/etc/localtime, follow=true): ${followedStat?.kind}`)
  }
}

/** What the workspace itself holds at `path`: a rooted handle crosses into no other mount. */
async function volumeNames(volume: RootedFilesystem, path: string): Promise<string> {
  const names: string[] = []
  for await (const page of volume.readdir(path)) {
    for (const entry of page) names.push(new TextDecoder().decode(entry.name))
  }
  return names.toSorted().join()
}

type VolumeCheck = (volume: RootedFilesystem, label: string) => Promise<void>

/** One start and stop of a runtime on the persistent workspace `name`. */
async function withPersistentRuntime(
  workers: ReturnType<typeof workersForEngine>,
  name: string,
  violations: string[],
  check: VolumeCheck,
  label: string,
): Promise<void> {
  const runtime = createRuntime({
    workers,
    filesystem: { storage: "opfs", name },
    timezone: "Asia/Tokyo",
  })
  try {
    await runtime.filesystem.ready()
    const volume = await runtime.filesystem.root("/")
    await check(volume, `${label} at start`)
    for (const path of ["/etc/localtime", "/usr/share/zoneinfo/Asia/Tokyo"]) {
      const zone = await runtime.filesystem.readFile(path)
      if (!zone || !hasTzifMagic(zone)) violations.push(`${label}: no zone data at ${path}`)
    }
    await check(volume, `${label} after reading zones`)
    await volume.close()
    await runtime.filesystem.sync()
  } finally {
    await runtime.dispose()
  }
}

/** Starting, stopping and reopening a runtime must leave `/usr` to whoever owns the workspace. */
async function checkPersistentVolume(
  workers: ReturnType<typeof workersForEngine>,
  violations: string[],
): Promise<void> {
  const name = "timezone-root-writes"
  const expectNames = async (volume: RootedFilesystem, path: string, want: string, at: string) => {
    const names = await volumeNames(volume, path)
    if (names !== want) violations.push(`${at}: ${path} holds ${names}, expected ${want}`)
  }
  const untouched: VolumeCheck = (volume, at) => expectNames(volume, ".", "dev,proc,run,tmp", at)
  await withPersistentRuntime(workers, name, violations, untouched, "new workspace")
  await withPersistentRuntime(workers, name, violations, untouched, "reopened workspace")
  if (violations.length > 0) return

  const install: VolumeCheck = async (volume) => {
    if ((await volumeNames(volume, ".")).includes("images")) return
    await volume.mkdir("images/one/usr/bin", { recursive: true })
    await volume.symlink("images/one/usr", "usr")
  }
  await withPersistentRuntime(workers, name, violations, install, "image install")
  const linked: VolumeCheck = (volume, at) => expectNames(volume, "images/one/usr", "bin", at)
  await withPersistentRuntime(workers, name, violations, linked, "linked /usr")
  const remove: VolumeCheck = async (volume, at) => {
    if (!(await volumeNames(volume, ".")).includes("usr")) return
    await volume.unlink("usr")
    await volume.unlink("images", { recursive: true })
    await untouched(volume, at)
  }
  await withPersistentRuntime(workers, name, violations, remove, "image removal")
}

async function checkSequentialAndCustomMounts(
  workers: ReturnType<typeof workersForEngine>,
  violations: string[],
): Promise<void> {
  // Sequential runtime with a different timezone proves per-runtime isolation after restart.
  const second = createRuntime({
    workers,
    filesystem: { storage: "memory" },
    timezone: "America/New_York",
  })
  try {
    await second.filesystem.ready()
    if (second.filesystem.timezone !== "America/New_York") {
      violations.push(`second.filesystem.timezone=${second.filesystem.timezone}`)
    }
    const nyLink = await second.filesystem.resolvePath("/etc/localtime")
    if (nyLink?.kind !== "symlink" || nyLink.target !== "/usr/share/zoneinfo/America/New_York") {
      violations.push(`second runtime localtime mismatch: ${JSON.stringify(nyLink)}`)
    }
    const nyBytes = await second.filesystem.readFile("/etc/localtime")
    if (!nyBytes || !hasTzifMagic(nyBytes)) {
      violations.push("second runtime /etc/localtime missing TZif magic")
    }
  } finally {
    await second.dispose()
  }

  // Zone data is served, not mounted, so an explicit mount list keeps it.
  const custom = createRuntime({
    workers,
    mounts: [{ at: "/", type: "tmpfs" }],
    timezone: "UTC",
  })
  try {
    await custom.filesystem.ready()
    const mountList = await custom.mounts.list()
    if (mountList.some((m) => m.type === "zoneinfofs")) {
      violations.push("explicit mounts unexpectedly mounted zoneinfofs")
    }
    const localtimeLink = await custom.filesystem.resolvePath("/etc/localtime")
    if (localtimeLink?.kind !== "symlink" || localtimeLink.target !== "/usr/share/zoneinfo/UTC") {
      violations.push(`custom mounts localtime target mismatch: ${JSON.stringify(localtimeLink)}`)
    }
    const utc = await custom.filesystem.readFile("/etc/localtime")
    if (!utc || !hasTzifMagic(utc)) violations.push("custom mounts /etc/localtime missing TZif")
  } finally {
    await custom.dispose()
  }
}

async function checkRuntimeLifecycle(
  engine: string,
  timezone: string,
  violations: string[],
): Promise<{
  readonly blobsChunkName: string
  readonly blobsBeforeRead: number
  readonly blobsAfterRead: number
}> {
  const workers = workersForEngine(engine)

  // Invalid explicit timezone must throw synchronously before launching Workers or holding the page.
  let threwInvalid = false
  try {
    createRuntime({ workers, timezone: "america/new_york" })
  } catch (err) {
    threwInvalid = err instanceof RangeError
  }
  if (!threwInvalid) violations.push("invalid timezone did not throw RangeError synchronously")

  await resetSplitStats(engine)
  let blobsChunkName = ""
  let blobsBeforeRead = -1
  let blobsAfterRead = -1

  const runtime = createRuntime({
    workers,
    filesystem: { storage: "memory" },
    timezone,
  })
  try {
    await runtime.filesystem.ready()
    if (runtime.filesystem.timezone !== timezone) {
      violations.push(`runtime.filesystem.timezone=${runtime.filesystem.timezone}`)
    }
    await checkMetadataWalks(runtime, timezone, violations)

    const beforeStats = await readSplitStats(engine)
    blobsChunkName = beforeStats.blobsChunkName
    blobsBeforeRead = beforeStats.blobsRequests
    if (beforeStats.workerRequests < 1) {
      violations.push(`expected split fs-worker request, got ${beforeStats.workerRequests}`)
    }
    if (beforeStats.blobsRequests !== 0) {
      violations.push(
        `expected 0 blobs chunk requests before first zone read, got ${beforeStats.blobsRequests}`,
      )
    }

    // First zone file read loads the split blobs chunk exactly once.
    const expectedTarget = `/usr/share/zoneinfo/${timezone}`
    const viaLocaltime = await runtime.filesystem.readFile("/etc/localtime")
    const viaZoneinfo = await runtime.filesystem.readFile(expectedTarget)
    const viaNy = await runtime.filesystem.readFile("/usr/share/zoneinfo/America/New_York")
    const validReads =
      viaLocaltime &&
      viaZoneinfo &&
      viaNy &&
      hasTzifMagic(viaLocaltime) &&
      hasTzifMagic(viaNy) &&
      bytesEqual(viaLocaltime, viaZoneinfo) &&
      !bytesEqual(viaLocaltime, viaNy)
    if (!validReads) {
      violations.push("TZif bytes via /etc/localtime did not match expected /usr/share/zoneinfo")
    }

    const afterStats = await readSplitStats(engine)
    blobsAfterRead = afterStats.blobsRequests
    if (afterStats.blobsRequests !== 1) {
      violations.push(
        `expected exactly 1 blobs chunk request after zone reads, got ${afterStats.blobsRequests}`,
      )
    }

    const zones = await runtime.filesystem.root("/usr/share/zoneinfo")
    const removeErr = await captureErrno(() => zones.unlink("UTC"))
    if (removeErr !== EROFS) violations.push(`unlink in zoneinfofs returned errno=${removeErr}`)
    await zones.close()

    // Physical /etc override via atomic rename and restore via unlink.
    await checkPhysicalEtcOverride(runtime, viaZoneinfo, violations)
  } finally {
    await runtime.dispose()
  }

  await checkSequentialAndCustomMounts(workers, violations)
  await checkPersistentVolume(workers, violations)
  return { blobsChunkName, blobsBeforeRead, blobsAfterRead }
}

/**
 * @browserEntry Runs split-worker lazy chunk proof, timezone isolation, lazy zoneinfo reads,
 * virtual `/etc/localtime` override/restore and untouched persistent volumes across real browser
 * Workers.
 */
export async function runTimezoneBrowser(
  engine: string,
  timezone: string,
): Promise<TimezoneBrowserReport> {
  const violations: string[] = []
  const lazy = await checkRuntimeLifecycle(engine, timezone, violations)
  const sizes = await checkSimultaneousSharedFilesystems(engine, violations)
  return {
    timezone,
    blobsChunkName: lazy.blobsChunkName,
    blobsBeforeRead: lazy.blobsBeforeRead,
    blobsAfterRead: lazy.blobsAfterRead,
    tokyoLen: sizes.tokyoLen,
    nyLen: sizes.nyLen,
    violations,
  }
}
