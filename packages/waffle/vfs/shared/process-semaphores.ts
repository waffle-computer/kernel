import { SEM_NSEMS_MAX, SEM_VALUE_MAX } from "../../core/wasi/semaphore-constants.js"
import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { VfsOpenFile } from "../ofd.js"
import { wakeEventWaiters } from "../kernel/event-waits.js"
import type { TmpfsDriver } from "../tmpfs.js"
import type { InodeId, MountId } from "../types.js"
import type { InodeSemaphore } from "./tmpfs-semaphore.js"

type TmpfsMounts = Pick<VfsEngine, "retainTmpfsMountRef" | "releaseTmpfsMountRef">

const FIRST_SEMAPHORE_ID = 1
/** Ids travel as u32, so the process stops handing them out past this one. */
export const LAST_SEMAPHORE_ID = 0xffff_ffff

/**
 * One open named semaphore of one process. It holds the file's inode and mount and no
 * description: there is no offset, flag or lock for closing it to touch.
 */
interface SemaphoreAttachment {
  readonly mountId: MountId
  readonly driver: TmpfsDriver
  readonly inode: InodeId
  readonly semaphore: InodeSemaphore
}

/**
 * The named semaphores one process has open, by id. An id is never used again in the process, so
 * a stale or invented one reaches nothing. The count is in the file, and each operation reads and
 * writes it in one turn of the filesystem kernel, which makes it atomic for every process.
 */
export class ProcessSemaphores {
  private readonly attachments = new Map<number, SemaphoreAttachment>()

  constructor(
    private readonly mounts: TmpfsMounts,
    private nextId: number = FIRST_SEMAPHORE_ID,
  ) {}

  async attach(file: Pick<VfsOpenFile, "mountId" | "inode">): Promise<number> {
    if (this.attachments.size >= SEM_NSEMS_MAX)
      throw new VfsErrnoError(Errno.EMFILE, "Too many open semaphores")
    if (this.nextId > LAST_SEMAPHORE_ID)
      throw new VfsErrnoError(Errno.EMFILE, "The process has used every semaphore id")
    const { mountId, inode } = file
    const driver = this.mounts.retainTmpfsMountRef(mountId)
    if (!driver) throw new VfsErrnoError(Errno.ENOTSUP, "A semaphore needs a tmpfs file")
    try {
      const semaphore = driver.semaphores.attach(inode)
      const id = this.nextId++
      this.attachments.set(id, { mountId, driver, inode, semaphore })
      return id
    } catch (error) {
      await this.mounts.releaseTmpfsMountRef(mountId)
      throw error
    }
  }

  /** Close `id`. The waiters wake, so that a thread still waiting on it finds it closed. */
  detach(id: number): Promise<void> {
    const attachment = this.require(id)
    this.attachments.delete(id)
    wakeEventWaiters(attachment.semaphore.waiters)
    return this.drop(attachment)
  }

  /** Take one unit, or return the waiters to enroll with while there is none. */
  tryTake(id: number): InodeSemaphore | undefined {
    const { driver, inode, semaphore } = this.require(id)
    const count = driver.semaphores.count(inode)
    if (count === 0) return semaphore
    driver.semaphores.store(inode, count - 1)
    return undefined
  }

  /** Add one unit and wake every waiter: one takes it and the others enroll again. */
  post(id: number): void {
    const { driver, inode, semaphore } = this.require(id)
    const count = driver.semaphores.count(inode)
    if (count === SEM_VALUE_MAX)
      throw new VfsErrnoError(Errno.EOVERFLOW, "Semaphore count is at its maximum")
    driver.semaphores.store(inode, count + 1)
    wakeEventWaiters(semaphore.waiters)
  }

  value(id: number): number {
    const { driver, inode } = this.require(id)
    return driver.semaphores.count(inode)
  }

  /** A forked child's table: the same semaphores under the same ids. */
  clone(): ProcessSemaphores {
    const child = new ProcessSemaphores(this.mounts, this.nextId)
    for (const [id, attachment] of this.attachments) {
      this.mounts.retainTmpfsMountRef(attachment.mountId)
      attachment.driver.semaphores.retain(attachment.inode)
      child.attachments.set(id, attachment)
    }
    return child
  }

  /** Close every semaphore at once, as the process ends. */
  async release(): Promise<void> {
    const released = Array.from(this.attachments.values(), (attachment) => this.drop(attachment))
    this.attachments.clear()
    await Promise.all(released)
  }

  private drop({ mountId, driver, inode }: SemaphoreAttachment): Promise<void> {
    driver.semaphores.release(inode)
    return this.mounts.releaseTmpfsMountRef(mountId)
  }

  private require(id: number): SemaphoreAttachment {
    const attachment = this.attachments.get(id)
    if (!attachment) throw new VfsErrnoError(Errno.EINVAL, `No open semaphore ${id}`)
    return attachment
  }
}
