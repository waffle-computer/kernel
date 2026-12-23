/**
 * The page's end of a pipe. It has one reader or writer, which makes one call at a time.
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

  constructor(
    private readonly process: PageProcess,
    private readonly fd: number,
  ) {}
  /** What is in the pipe, once there is something. Nothing when nobody writes any more, or when this end was closed. */
  async read(): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const chunk = await this.use(undefined, () => this.process.take(this.fd, PIPE_BYTES))
    return this.isClosed ? undefined : chunk
  }
  /** How many of these bytes found room, once some did. 0 when nobody reads any more, or when this end was closed. */
  async write(bytes: Uint8Array): Promise<number> {
    const count = await this.use(0, () => this.process.give(this.fd, bytes))
    return this.isClosed ? 0 : Math.max(count, 0)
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
