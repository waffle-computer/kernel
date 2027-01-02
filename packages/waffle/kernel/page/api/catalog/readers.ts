/** Multiple file handles and aliases can request the same installed bytes. Only the last cancellation stops the source. */
import { unlessAborted } from "../../../late/aborts.ts"

interface Reading {
  readonly stop: AbortController
  readonly bytes: Promise<Uint8Array>
  readers: number
}

export class Readers {
  private current: Reading | undefined

  async read(
    signal: AbortSignal,
    load: (stop: AbortSignal) => Promise<Uint8Array>,
  ): Promise<Uint8Array> {
    signal.throwIfAborted()
    const reading = this.current ?? this.begin(load)
    reading.readers++
    try {
      return await unlessAborted(reading.bytes, signal)
    } finally {
      reading.readers--
      if (!reading.readers && this.current === reading) this.stop()
    }
  }

  stop(): void {
    const reading = this.current
    this.current = undefined
    reading?.stop.abort()
  }

  private begin(load: (stop: AbortSignal) => Promise<Uint8Array>): Reading {
    const stop = new AbortController()
    const reading = { stop, bytes: load(stop.signal), readers: 0 }
    this.current = reading
    const forget = (): void => {
      if (this.current === reading) this.current = undefined
    }
    reading.bytes.then(forget, forget)
    return reading
  }
}
