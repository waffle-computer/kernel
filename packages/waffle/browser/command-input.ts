import { PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { ProcessError } from "../proc/types.js"
import { yieldTask } from "../proc/supervisor/task-turn.js"

const BATCH = 32

/** Cancels a stream that no command will read. It stays locked, as one that was read does. */
export function discardInput(
  source: Uint8Array | ReadableStream<Uint8Array> | "closed" | undefined,
) {
  if (!(source instanceof ReadableStream) || source.locked) return
  void source
    .getReader()
    .cancel()
    .catch(() => {})
}

export class CommandInput {
  private readonly reader?: ReadableStreamDefaultReader<Uint8Array>
  private closed = false
  private readonly joined: Promise<void>

  constructor(
    private readonly writer: PipeEndpoint,
    source: Uint8Array | ReadableStream<Uint8Array>,
    fail: (error: unknown) => void,
  ) {
    if (source instanceof ReadableStream) this.reader = source.getReader()
    this.joined = Promise.all([
      this.pump(source)
        .catch((error) => {
          if (!this.closed) fail(error)
        })
        .finally(() => this.close()),
      writer.waitReaderHangup().then(() => this.close()),
    ]).then(() => {})
    void this.joined.catch(fail)
  }

  stop(): Promise<void> {
    this.close()
    return this.joined
  }

  private close(): void {
    if (this.closed) return
    this.closed = true
    this.writer.close()
    // The stream stays locked, so only its reader can cancel it. A finished source ignores this.
    void this.reader?.cancel().catch(() => {})
  }

  private async pump(source: Uint8Array | ReadableStream<Uint8Array>): Promise<void> {
    if (source instanceof Uint8Array) {
      await this.write(source)
      return
    }
    let chunks = 0
    while (this.reader && !this.closed) {
      const next = await this.reader.read()
      if (this.closed || next.done) return
      if (!(next.value instanceof Uint8Array))
        throw new TypeError("Command stdin requires byte chunks")
      await this.write(next.value)
      if (++chunks % BATCH === 0) await yieldTask()
    }
  }

  private async write(bytes: Uint8Array): Promise<void> {
    let offset = 0,
      writes = 0,
      waited = false
    while (!this.closed && offset < bytes.length) {
      const accepted = this.writer.tryWrite([bytes.subarray(offset)])
      if (accepted === -PipeErrno.PIPE) {
        this.close()
        return
      }
      if (accepted === -PipeErrno.AGAIN) {
        // Refused again right after the wait: only a task, not a promise job, lets timers run.
        if (waited) await yieldTask()
        await this.writer.waitWritable()
        waited = true
        continue
      }
      waited = false
      if (accepted <= 0) throw new ProcessError(-accepted, "Command stdin write failed")
      offset += accepted
      if (++writes % BATCH === 0) await yieldTask()
    }
  }
}
