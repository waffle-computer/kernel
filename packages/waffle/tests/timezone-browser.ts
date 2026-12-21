import { SharedFilesystem } from "../browser/shared-fs.js"
import { EEXIST, EROFS } from "../core/control/errno.js"
import { createRuntime } from "../runtime.js"
import { fsErrno } from "../vfs/runtime-bridge.js"

const WORKERS = {
  fs: "/fs-worker.js",
  preview1: "/preview1-worker.js",
  notification: "/notification-worker.js",
  processOwner: "/process-owner-worker.js",
} as const

const TZIF_MAGIC = [0x54, 0x5a, 0x69, 0x66] as const

interface TimezoneBrowserReport {
  readonly timezone: string
  readonly tokyoLen: number
  readonly nyLen: number
  readonly violations: readonly string[]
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

async function checkSimultaneousSharedFilesystems(violations: string[]): Promise<{
  readonly tokyoLen: number
  readonly nyLen: number
}> {
  const fsTokyo = new SharedFilesystem({
    storage: "memory",
    timezone: "Asia/Tokyo",
    worker: WORKERS.fs,
  })
  const fsNy = new SharedFilesystem({
    storage: "memory",
    timezone: "America/New_York",
    worker: WORKERS.fs,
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

async function checkRuntimeLifecycle(timezone: string, violations: string[]): Promise<void> {
  // Invalid explicit timezone must throw synchronously before launching Workers or holding the page.
  let threwInvalid = false
  try {
    createRuntime({ workers: WORKERS, timezone: "america/new_york" })
  } catch (err) {
    threwInvalid = err instanceof RangeError
  }
  if (!threwInvalid) violations.push("invalid timezone did not throw RangeError synchronously")

  const runtime = createRuntime({
    workers: WORKERS,
    filesystem: { storage: "memory" },
    timezone,
  })
  try {
    await runtime.filesystem.ready()
    if (runtime.filesystem.timezone !== timezone) {
      violations.push(`runtime.filesystem.timezone=${runtime.filesystem.timezone}`)
    }

    // Bare root: /etc must NOT be materialized.
    const etcStat = await runtime.filesystem.stat("/etc")
    if (etcStat !== undefined)
      violations.push(`bare root materialized /etc: ${JSON.stringify(etcStat)}`)

    const resolved = await runtime.filesystem.resolvePath("/etc/localtime")
    const expectedTarget = `/usr/share/zoneinfo/${timezone}`
    if (resolved?.kind !== "symlink" || resolved.target !== expectedTarget) {
      violations.push(`bare resolvePath(/etc/localtime) got ${JSON.stringify(resolved)}`)
    }

    // Lazy read from /etc/localtime and /usr/share/zoneinfo/<tz>.
    const viaLocaltime = await runtime.filesystem.readFile("/etc/localtime")
    const viaZoneinfo = await runtime.filesystem.readFile(expectedTarget)
    if (
      !viaLocaltime ||
      !viaZoneinfo ||
      !hasTzifMagic(viaLocaltime) ||
      !bytesEqual(viaLocaltime, viaZoneinfo)
    ) {
      violations.push("TZif bytes via /etc/localtime did not match /usr/share/zoneinfo")
    }

    // Case-sensitive zoneinfo lookup and read-only enforcement.
    const wrongCase = await runtime.filesystem.stat("/usr/share/zoneinfo/america/new_york")
    if (wrongCase !== undefined)
      violations.push("wrong-case zoneinfo lookup unexpectedly succeeded")
    const writeErr = await captureErrno(() =>
      runtime.filesystem.writeFile("/usr/share/zoneinfo/UTC", new Uint8Array([1])),
    )
    if (writeErr !== EROFS) violations.push(`write to zoneinfofs returned errno=${writeErr}`)

    // Physical /etc override via atomic rename and restore via unlink.
    await checkPhysicalEtcOverride(runtime, viaZoneinfo, violations)
  } finally {
    await runtime.dispose()
  }

  // Explicit mounts omitting /usr/share/zoneinfo must be respected across restart.
  const custom = createRuntime({
    workers: WORKERS,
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
  } finally {
    await custom.dispose()
  }
}

/**
 * @browserEntry Runs timezone isolation, lazy zoneinfo reads, and virtual `/etc/localtime`
 * override/restore checks across real browser Workers.
 */
export async function runTimezoneBrowser(timezone: string): Promise<TimezoneBrowserReport> {
  const violations: string[] = []
  const sizes = await checkSimultaneousSharedFilesystems(violations)
  await checkRuntimeLifecycle(timezone, violations)
  return {
    timezone,
    tokyoLen: sizes.tokyoLen,
    nyLen: sizes.nyLen,
    violations,
  }
}
