import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts"
import type { RuntimeChild } from "../image-records.js"
import type { ProcessThreadImages } from "./images.js"
import type { ThreadLaunchHost } from "./launch.js"

/** The loaded component: its image launcher and its process-wide stops. */
interface LoadedThreads {
  readonly images: ProcessThreadImages
  readonly stop: typeof import("./launch.js").stopThreadImages
  readonly stopSiblings: typeof import("./launch.js").stopExecSiblings
}

/**
 * The page's thread component, loaded on the runtime's first `thread-spawn`, so a runtime that
 * never spawns a thread never loads it. It answers the owner's thread launches and exit notices,
 * and stops a process's thread images after cancelling the process's queued launches.
 */
export class PageThreads {
  #loaded?: Promise<LoadedThreads>

  constructor(
    private readonly host: () => ThreadLaunchHost,
    /** The component could not load: no image will answer `ticket`. */
    private readonly unavailable: (ticket: number, error: unknown) => void,
  ) {}

  /** The owner reserved a thread for `thread-spawn` and asks for its image. */
  launch(payload: ThreadLaunchPayload): void {
    this.#loaded ??= import("./launch.js").then((module) => ({
      images: module.createThreadImages(this.host()),
      stop: module.stopThreadImages,
      stopSiblings: module.stopExecSiblings,
    }))
    void this.#loaded.then(
      (loaded) => loaded.images.launch(payload),
      (error) => this.unavailable(payload.ticket, error),
    )
  }

  /** Thread image `key` announced its exit. Only a loaded component has images. */
  exiting(key: number): void {
    void this.#loaded?.then((loaded) => loaded.images.exiting(key))
  }

  /** The runtime is going away: queued launches end and nothing more launches. */
  dispose(): void {
    void this.#loaded?.then((loaded) => loaded.images.dispose())
  }

  /** Start the stop of every thread image of `main`'s process; none when it has none. */
  async stop(main: RuntimeChild): Promise<Promise<void>[]> {
    if (!this.#loaded) return []
    const loaded = await this.#loaded
    if (main.ownerImage !== undefined) loaded.images.cancel(main.ownerImage)
    return loaded.stop(this.host(), main)
  }

  /** `exec` replaces `main`'s process image: stop every thread image but the caller's. */
  async stopSiblings(main: RuntimeChild, caller: number, stopMain: () => Promise<void>) {
    if (!this.#loaded) return
    const loaded = await this.#loaded
    if (main.ownerImage !== undefined) loaded.images.cancel(main.ownerImage)
    await loaded.stopSiblings(this.host(), main, caller, stopMain)
  }
}
