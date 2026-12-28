/**
 * The page's end of a pipe. It has one reader or writer, which makes one call at a time. Only `unread` may wait beside that.
 *
 * A descriptor's number goes to somebody else as soon as it is closed, and a call that waits looks its number up again when it
 * goes on. So an end that is closed during a call gives its number back only after that. Otherwise the call could take the
 * bytes of the next command.
 */
import type { PageProcess } from "../../own/process.ts"

/** A pipe holds so much. */
export const PIPE_BYTES = 64 * 1024

export class PipeEnd {
  private isBusy = false
  private isClosed = false
  /** What is in the pipe is all that is still wanted. */
  isLast = false

  constructor(
    private readonly process: PageProcess,
    private readonly fd: number,
  ) {}
  /** What is in the pipe, once there is something. Nothing when nobody writes any more, or when this end is closed or empty at `last`. */
  read(): Promise<Uint8Array<ArrayBuffer> | undefined> {
    return this.use(undefined, () => this.process.take(this.fd, PIPE_BYTES, () => this.isLast))
  }
  /** From now on `read` waits for nothing more, though somebody may still write. */
  last(): void {
    this.isLast = true
    this.process.goOn()
  }
  /** How many of these bytes found room, once some did. Nothing when nobody reads any more, or when this end is closed. */
  async write(bytes: Uint8Array): Promise<number | undefined> {
    const count = await this.use(undefined, () => this.process.give(this.fd, bytes))
    return count === undefined || count < 0 ? undefined : count
  }
  /** Settled once nobody can read any more, or some time after this end is closed or `isEnough`. */
  unread(isEnough: () => boolean): Promise<void> {
    return this.process.unread(this.fd, () => this.isClosed || isEnough())
  }
  /** False if the pipe closes without a request for input. */
  whenReading(): Promise<boolean> {
    return this.process.whenReading(this.fd, () => this.isClosed)
  }
  /** Whether nobody can read any more, or this end is closed. */
  isUnread(): Promise<boolean> {
    return this.use(true, () => this.process.isUnread(this.fd))
  }
  private async use<T>(nothing: T, call: () => Promise<T>): Promise<T> {
    if (this.isClosed) return nothing
    this.isBusy = true
    try {
      return await call()
    } finally {
      this.isBusy = false
      if (this.isClosed) await this.process.close(this.fd)
    }
  }
  async close(): Promise<void> {
    if (this.isClosed) return
    this.isClosed = true
    if (!this.isBusy) await this.process.close(this.fd)
  }
}
