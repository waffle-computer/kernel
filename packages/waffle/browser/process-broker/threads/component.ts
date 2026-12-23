import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts"
import type { RuntimeChild } from "../image-records.js"
import type { ProcessThreadImages } from "./images.js"
import type { ThreadLaunchHost } from "./launch.js"

/** What the page uses of the component's module. */
export type ThreadComponentModule = Pick<
  typeof import("./launch.js"),
  "createThreadImages" | "stopThreadImages" | "stopExecSiblings"
>

/** The loaded component: its image launcher and its process-wide stops. */
interface LoadedThreads {
  readonly images: ProcessThreadImages
  readonly stop: ThreadComponentModule["stopThreadImages"]
  readonly stopSiblings: ThreadComponentModule["stopExecSiblings"]
}

const loadThreadComponent = (): Promise<ThreadComponentModule> => import("./launch.js")

/**
 * The page's thread component, loaded on the runtime's first `thread-spawn`, so a runtime that
 * never spawns a thread never loads it. It answers the owner's thread launches and exit notices,
 * and stops a process's thread images after cancelling the process's queued launches.
 */
/** A loading failure is the launch's to answer; the other uses of the component have nothing to do. */
function ignore(): void {}

export class PageThreads {
  #loaded?: Promise<LoadedThreads>
  /** The component once loaded, for the synchronous cancel. */
  #ready?: LoadedThreads
  #disposed = false

  constructor(
    private readonly host: () => ThreadLaunchHost,
    /** The component could not load: no image will answer `ticket`. */
    private readonly unavailable: (ticket: number, error: unknown) => void,
    private readonly load: () => Promise<ThreadComponentModule> = loadThreadComponent,
  ) {}

  /** The owner reserved a thread for `thread-spawn` and asks for its image. */
  launch(payload: ThreadLaunchPayload): void {
    if (this.#disposed) return
    this.#loaded ??= this.load().then((module) => {
      const loaded = {
        images: module.createThreadImages(this.host()),
        stop: module.stopThreadImages,
        stopSiblings: module.stopExecSiblings,
      }
      // Disposed while loading: the images start disposed and launch nothing.
      if (this.#disposed) loaded.images.dispose()
      this.#ready = loaded
      return loaded
    }, this.#unloaded)
    void this.#loaded.then(
      (loaded) => loaded.images.launch(payload),
      (error) => this.unavailable(payload.ticket, error),
    )
  }

  /** The launches that waited for this load fail; the next one loads again. */
  readonly #unloaded = (error: unknown): never => {
    this.#loaded = undefined
    throw error
  }

  /** Thread image `key` announced its exit. Only a loaded component has images. */
  exiting(key: number): void {
    void this.#loaded?.then((loaded) => loaded.images.exiting(key), ignore)
  }

  /**
   * `main`'s process stopped: its queued launches fail now, whether or not it still runs a thread
   * image. Nothing is queued before the component loads.
   */
  cancel(main: Pick<RuntimeChild, "ownerImage">): void {
    if (main.ownerImage !== undefined) this.#ready?.images.cancel(main.ownerImage)
  }

  /** The runtime is going away: queued launches end and nothing more launches. */
  dispose(): void {
    this.#disposed = true
    this.#ready?.images.dispose()
  }

  /** Start the stop of every thread image of `main`'s process; none when it has none. */
  async stop(main: RuntimeChild): Promise<Promise<void>[]> {
    const loaded = await this.#loaded?.catch(ignore)
    if (!loaded) return []
    this.cancel(main)
    return loaded.stop(this.host(), main)
  }

  /** `exec` replaces `main`'s process image: stop every thread image but the caller's. */
  async stopSiblings(main: RuntimeChild, caller: number, stopMain: () => Promise<void>) {
    const loaded = await this.#loaded?.catch(ignore)
    if (!loaded) return
    this.cancel(main)
    await loaded.stopSiblings(this.host(), main, caller, stopMain)
  }
}
