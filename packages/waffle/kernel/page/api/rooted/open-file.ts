/** `OpenFile` and `RevisionReader`, as the page hands them out. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { FileLocks } from "../../own/rooted/locks.ts"
import type { OpenedFile } from "../../own/rooted/opened.ts"
import type { Revision } from "../../own/rooted/reading.ts"
import type { Session } from "../../own/rooted/session.ts"
import type { OpenFile, RevisionReader } from "../../types/rooted.ts"
import { lockOrder, whenceOf } from "./input.ts"
import { inodeStat, syncResult } from "./views.ts"

/** Something open that one caller holds. Once closed it takes no more calls, and closing it again does nothing. */
class Held {
  private readonly closing = new AbortController()
  constructor(
    private readonly session: Session,
    private readonly what: { close(): Promise<void> },
  ) {
    session.keep(this)
  }
  /** For a call that may have to wait for somebody else. */
  get closed(): AbortSignal {
    return this.closing.signal
  }
  call<T>(work: () => Promise<T>): Promise<T> {
    return this.session.call(async () => {
      if (this.closed.aborted) throw new VfsErrnoError(Errno.EBADF, "The file is closed")
      return work()
    })
  }
  async close(): Promise<void> {
    if (this.closed.aborted) return
    this.closing.abort()
    await this.what.close()
    await this.session.close(this)
  }
}

export interface OpenParts {
  readonly session: Session
  readonly locks: FileLocks
}

export function openFileOf(parts: OpenParts, file: OpenedFile, volume: number): OpenFile {
  const { locks, session } = parts
  const close = async (): Promise<void> => {
    await locks.closing(file)
    await file.close()
  }
  const held = new Held(session, { close })
  return {
    stat: () => held.call(async () => inodeStat(await file.stat())),
    read: (into, { offset } = {}) => held.call(() => file.read(into, offset)),
    write: (bytes, { offset } = {}) => held.call(() => file.write(bytes, offset)),
    seek: (offset, whence) => held.call(() => file.seek(offset, whenceOf(whence))),
    truncate: (size) => held.call(() => file.truncate(size)),
    sync: () => held.call(async () => syncResult(volume, await session.saving.all())),
    lock: (request) =>
      held.call(() => {
        const order = lockOrder(request, held.closed)
        return file.during(() => locks.change(file, order))
      }),
    duplicate: () => held.call(async () => openFileOf(parts, file.share(), volume)),
    close: () => held.close(),
  }
}

export function readerOf(session: Session, revision: Revision): RevisionReader {
  const held = new Held(session, revision)
  const { version, size } = revision
  return {
    version,
    size: BigInt(size),
    read: (into, offset) => held.call(() => revision.read(into, offset)),
    close: () => held.close(),
  }
}
