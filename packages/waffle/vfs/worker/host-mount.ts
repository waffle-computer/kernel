import { encodeBytePath, isDot, isDotDot, parseMountPath } from "../bytes.js"
import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { DriverKind, type MountInfo } from "../types.js"
import type { KernelWorkerMountConfig } from "./protocol.js"

/** Only the Node filesystem entry supplies this capability. */
export interface HostMounts {
  readonly platform: string
  mount(engine: VfsEngine, spec: KernelWorkerMountConfig, signal: AbortSignal): Promise<MountInfo>
  drain(): Promise<void>
}

function validId(id: number): boolean {
  return Number.isInteger(id) && id >= 0 && id < 0xffff_ffff
}

function checkHostSpec(spec: KernelWorkerMountConfig): void {
  const { hostPath, owner } = spec
  if (typeof hostPath !== "string" || !hostPath.startsWith("/") || hostPath.includes("\0")) {
    throw new VfsErrnoError(Errno.EINVAL, "Expected an absolute host directory path")
  }
  if (owner !== undefined && (!owner || !validId(owner.uid) || !validId(owner.gid))) {
    throw new VfsErrnoError(Errno.EINVAL, "Expected a host directory owner uid and gid")
  }
  for (const flag of [spec.readOnly, spec.noexec, spec.createMountPoint, spec.crossMounts]) {
    if (flag !== undefined && typeof flag !== "boolean") {
      throw new VfsErrnoError(Errno.EINVAL, "Expected a boolean host mount option")
    }
  }
  const { components } = parseMountPath(encodeBytePath(spec.at))
  if (!components.length || components.some((part) => isDot(part) || isDotDot(part))) {
    throw new VfsErrnoError(Errno.EINVAL, "Mount a host directory below the guest root")
  }
}

/** Check the whole list before INIT can create a mount point or open a backing. */
export function checkHostMounts(specs: readonly KernelWorkerMountConfig[], host?: HostMounts) {
  let count = 0
  for (const spec of specs) {
    if (spec.type !== DriverKind.HOST) continue
    checkHostSpec(spec)
    count++
  }
  if (!count) return
  if (!host) throw new VfsErrnoError(Errno.ENOTSUP, "Host directories require Linux nodeWorkers()")
  if (host.platform !== "linux") {
    throw new VfsErrnoError(
      Errno.ENOTSUP,
      `Host directories require Linux, running on ${host.platform}`,
    )
  }
  if (count > 1) throw hostBusy()
}

export function hostBusy(): VfsErrnoError {
  return new VfsErrnoError(Errno.EBUSY, "One host directory per kernel. Use a bind for aliases")
}
