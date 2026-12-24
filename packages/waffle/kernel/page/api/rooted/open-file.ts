/** `OpenFile` and `RevisionReader`, as the page hands them out. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { FileLocks } from "../../own/rooted/locks.ts"
import type { OpenedFile } from "../../own/rooted/opened.ts"
import type { Revision } from "../../own/rooted/reading.ts"
import type { Session } from "../../own/rooted/session.ts"
import type { OpenFile, RevisionReader } from "../../types/rooted.ts"
import { lockOrder, whenceOf } from "./input.ts"
import { inodeStat, syncResult } from "./views.ts"

/** Something open that one caller holds. Once closed it takes no more calls. */
class Held {
  private readonly closing = new AbortController()
  constructor(
    private readonly session: Session,
    private readonly what: { close(): Promise<void> },
  ) {}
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
  /** For the session, which does it once. */
  close(): Promise<void> {
    this.closing.abort()
    return this.what.close()
  }
}

export interface OpenParts {
  readonly session: Session
  readonly locks: FileLocks
}

export function openFileOf(parts: OpenParts, file: OpenedFile, volume: number): OpenFile {
  const { locks, session } = parts
  const close = async (): Promise<void> => {
    try {
      await locks.closing(file)
    } finally {
      await file.close()
    }
  }
  const held = session.keep(new Held(session, { close }))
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
    close: () => session.close(held),
  }
}

export function readerOf(session: Session, revision: Revision): RevisionReader {
  const held = session.keep(new Held(session, revision))
  const { version, size } = revision
  return {
    version,
    size: BigInt(size),
    read: (into, offset) => held.call(() => revision.read(into, offset)),
    close: () => session.close(held),
  }
}
