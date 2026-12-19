import { MAX_SIGNAL_NESTING } from "../../core/control/signal-restart.js"

/** The Worker of an `exec` that gets the new program's memory while the old one still runs. */
export interface PreloadedProgram {
  /** Rejects if there is no memory, or if the Worker fails. */
  readonly ready: Promise<void>
  /** Whether this Worker is for `module`. */
  runs(module: WebAssembly.Module): boolean
  /** Ends the Worker, unless the new program took it over. Never rejects. */
  stop(): Promise<void>
}

/**
 * The Workers that one process's withdrawn execs left running. A call that asks again takes its Worker
 * back, so that signals which arrive faster than a Worker starts can't hold the exec up for good.
 */
export class KeptImages {
  private readonly images = new Map<string, PreloadedProgram>()

  /** False if `call` can't keep another Worker. */
  keep(call: string, image: PreloadedProgram): boolean {
    // Handlers nest only so deep. A guest that never lets go must not collect Workers here.
    if (this.images.has(call) || this.images.size > MAX_SIGNAL_NESTING) return false
    this.images.set(call, image)
    return true
  }

  /** `call` asks again and owns its Worker from here on. */
  take(call: string): PreloadedProgram | undefined {
    const image = this.images.get(call)
    this.images.delete(call)
    return image
  }

  /** `call` returned, so it no longer starts a program. */
  release(call: string): void {
    void this.take(call)?.stop()
  }

  /** No call of the process returns any more. */
  async releaseAll(): Promise<void> {
    const images = Array.from(this.images.values())
    this.images.clear()
    await Promise.all(images.map((image) => image.stop()))
  }
}
