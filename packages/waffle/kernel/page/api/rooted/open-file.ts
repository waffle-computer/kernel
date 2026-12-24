/** `OpenFile` and `RevisionReader`, as the page hands them out. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { OpenedFile } from "../../own/rooted/opened.ts"
import type { Revision } from "../../own/rooted/reading.ts"
import type { Session } from "../../own/rooted/session.ts"
import type { OpenFile, RevisionReader } from "../../types/rooted.ts"
import { notBuiltLater } from "../not-built.ts"
import { whenceOf } from "./input.ts"
import { inodeStat, syncResult } from "./views.ts"

/** Something open that one caller holds. Once closed it takes no more calls, and closing it again does nothing. */
class Held {
  private isClosed = false
  constructor(
    private readonly session: Session,
    private readonly what: { close(): Promise<void> },
  ) {
    session.keep(this)
  }
  call<T>(work: () => Promise<T>): Promise<T> {
    return this.session.call(async () => {
      if (this.isClosed) throw new VfsErrnoError(Errno.EBADF, "The file is closed")
      return work()
    })
  }
  async close(): Promise<void> {
    if (this.isClosed) return
    this.isClosed = true
    await this.what.close()
    await this.session.close(this)
  }
}

export function openFileOf(session: Session, file: OpenedFile, volume: number): OpenFile {
  const held = new Held(session, file)
  return {
    stat: () => held.call(async () => inodeStat(await file.stat())),
    read: (into, { offset } = {}) => held.call(() => file.read(into, offset)),
    write: (bytes, { offset } = {}) => held.call(() => file.write(bytes, offset)),
    seek: (offset, whence) => held.call(() => file.seek(offset, whenceOf(whence))),
    truncate: (size) => held.call(() => file.truncate(size)),
    sync: () => held.call(async () => syncResult(volume, await session.saving.all())),
    lock: notBuiltLater("OpenFile.lock"),
    duplicate: () => held.call(async () => openFileOf(session, file.share(), volume)),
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
