import { MAX_SIGNAL_NESTING } from "../../core/control/signal-restart.js"

/** The Worker of an `exec` that gets the new program's memory while the old one still runs. */
export interface PreloadedProgram {
  /** Rejects if there is no memory, or if the Worker has failed, even after it was ready. */
  ready(): Promise<void>
  /** Whether this Worker is for `module`. */
  runs(module: WebAssembly.Module | undefined): boolean
  /** Ends the Worker, unless the new program took it over. Never rejects, and waits only so long. */
  stop(): Promise<void>
}

/**
 * The Workers that one process's withdrawn execs left running. A call that asks again takes its Worker
 * back, so that signals which arrive faster than a Worker starts can't hold the exec up for good.
 */
export class KeptImages {
  private readonly images = new Map<string, PreloadedProgram>()
  private stopping = Promise.resolve()

  /** False if `call` can't keep another Worker. */
  keep(call: string, image: PreloadedProgram): boolean {
    // Handlers nest only so deep. A guest that never lets go must not collect Workers here.
    if (this.images.has(call) || this.images.size > MAX_SIGNAL_NESTING) return false
    this.images.set(call, image)
    return true
  }

  /** `call` asks again and owns its Worker from here on, unless it now wants another `module`. */
  take(call: string, module: WebAssembly.Module | undefined): PreloadedProgram | undefined {
    const image = this.images.get(call)
    if (!image?.runs(module)) {
      this.release(call)
      return undefined
    }
    this.images.delete(call)
    return image
  }

  /** `call` returned, so it no longer starts a program. */
  release(call: string): void {
    const image = this.images.get(call)
    if (!image) return
    this.images.delete(call)
    // Without the results, which would hold those of every release before.
    this.stopping = Promise.all([this.stopping, image.stop()]).then(() => {})
  }

  /**
   * Settles once every released Worker has stopped, so that the next `exec` finds its memory free,
   * or has had its time to.
   */
  released(): Promise<void> {
    return this.stopping
  }

  /** No call of the process returns any more. */
  async releaseAll(): Promise<void> {
    const images = Array.from(this.images.values())
    this.images.clear()
    await Promise.all(images.map((image) => image.stop()))
    await this.stopping
  }
}
