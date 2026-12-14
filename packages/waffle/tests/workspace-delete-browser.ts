import { SharedFilesystem } from "../browser/shared-fs.js"
import { DISKFS_OPFS_ROOT } from "../vfs/diskfs/opfs-layout.js"
import { Errno, isVfsErrnoError } from "../vfs/errno.js"
import { workspaces as api } from "../workspaces.js"

export interface DeletePageApi {
  createAndOpenWorker(name: string): Promise<string>
  waitForLockFree(id: string, timeoutMs: number): Promise<void>
  /**
   * Create a workspace and open a runtime on it here that answers takeover requests with each
   * of `answers` in turn, checkpointing `/checkpoint.txt` before every answer.
   */
  openConsentingWorker(name: string, answers: readonly ("release" | "decline")[]): Promise<string>
  /** `workspaces.requestTakeover` from here: its status, busy reason if any, and durable receipt. */
  takeOver(id: string): Promise<{
    readonly status: string
    readonly reason?: string
    readonly volume?: string
    readonly commit?: string
  }>
  /** Read one file of a workspace through a read-only session here. */
  readWorkspaceFile(id: string, path: string): Promise<string>
  /** `openElsewhere` as `list()` and `inspect()` report it here. */
  openElsewhere(id: string): Promise<{ readonly listed: boolean; readonly inspected: boolean }>
  /** Mount a removed workspace by id: the errno it fails with, and whether OPFS storage came back. */
  mountRemoved(id: string): Promise<{ readonly errno: number; readonly recreated: boolean }>
  removeAndInspect(id: string): Promise<{
    readonly status: "deleted"
    readonly lockHeldImmediately: boolean
    readonly listedAfterRemove: boolean
    readonly inspectErrno: number
  }>
}

const heldWorkers: SharedFilesystem[] = []

async function isLockHeld(id: string): Promise<boolean> {
  const held = (await navigator.locks.query()).held ?? []
  return held.some((lock) => lock.name === `waffle-diskfs-lock-${id}`)
}

async function captureErrno(work: Promise<unknown>): Promise<number> {
  try {
    await work
    return 0
  } catch (error) {
    if (isVfsErrnoError(error)) return error.errno
    throw error
  }
}

async function hasOpfsVolumeDir(id: string): Promise<boolean> {
  try {
    const root = await navigator.storage.getDirectory()
    const disks = await root.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: false })
    await disks.getDirectoryHandle(id, { create: false })
    return true
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return false
    throw error
  }
}

const pageApi: DeletePageApi = {
  async createAndOpenWorker(name) {
    const info = await api.create({ name })
    const fs = new SharedFilesystem({
      mounts: [{ at: "/", type: "diskfs", workspace: info.id }],
      worker: "/fs-worker.js",
    })
    heldWorkers.push(fs)
    await fs.ready()
    await fs.writeFileDurable("/probe.txt", new TextEncoder().encode("held-by-worker"))
    return info.id
  },

  async waitForLockFree(id, timeoutMs) {
    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      if (!(await isLockHeld(id))) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`Timed out waiting for lock waffle-diskfs-lock-${id} to release`)
  },

  async openConsentingWorker(name, answers) {
    const info = await api.create({ name })
    const pending = answers.slice()
    let round = 0
    const fs: SharedFilesystem = new SharedFilesystem({
      mounts: [{ at: "/", type: "diskfs", workspace: info.id }],
      worker: "/fs-worker.js",
      workspaceOwnership: {
        releaseTimeoutMs: 5_000,
        onReleaseRequest: async () => {
          round++
          await fs.writeFileDurable("/checkpoint.txt", new TextEncoder().encode(`round ${round}`))
          return pending.shift() ?? "decline"
        },
      },
    })
    heldWorkers.push(fs)
    await fs.ready()
    return info.id
  },

  async takeOver(id) {
    const result = await api.requestTakeover(id, { timeoutMs: 10_000 })
    if (result.status === "busy") return { status: result.status, reason: result.reason }
    return {
      status: result.status,
      volume: result.lastCommit.volume,
      commit: String(result.lastCommit.commit),
    }
  },

  async readWorkspaceFile(id, path) {
    const session = await api.open(id, { writable: false })
    try {
      return new TextDecoder().decode((await session.filesystem.readFile(path)).bytes)
    } finally {
      await session.close()
    }
  },

  async openElsewhere(id) {
    const liveness = { liveness: true }
    const listed = (await api.list(liveness)).find((entry) => entry.id === id)
    if (!listed) throw new Error(`Workspace ${id} is not listed`)
    const inspected = await api.inspect(id, liveness)
    return { listed: listed.openElsewhere === true, inspected: inspected.openElsewhere === true }
  },

  async mountRemoved(id) {
    const fs = new SharedFilesystem({
      mounts: [{ at: "/", type: "diskfs", workspace: id }],
      worker: "/fs-worker.js",
    })
    try {
      const errno = await captureErrno(fs.ready())
      return { errno, recreated: await hasOpfsVolumeDir(id) }
    } finally {
      await fs.dispose()
    }
  },

  async removeAndInspect(id) {
    const result = await api.remove(id)
    const lockHeldImmediately = await isLockHeld(id)
    const listedAfterRemove = (await api.list()).some((entry) => entry.id === id)
    const inspectErrno = await captureErrno(api.inspect(id))
    if (inspectErrno !== Errno.ENOENT) {
      throw new Error(`Expected ENOENT (${Errno.ENOENT}) from inspect, got ${inspectErrno}`)
    }
    return {
      status: result.status,
      lockHeldImmediately,
      listedAfterRemove,
      inspectErrno,
    }
  },
}

;(globalThis as unknown as { __waffleWorkspaceDelete: DeletePageApi }).__waffleWorkspaceDelete =
  pageApi
