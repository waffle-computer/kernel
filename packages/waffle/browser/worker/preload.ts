import type { LifetimeArm } from "../../core/lifetime.js"

/** Before assignment only the Worker's own lifetime lock names may cross the boundary. */
export const MAIN_PRELOAD = "preload-main"
/** Before assignment only the Worker's own lifetime lock names may cross the boundary. */
export const THREAD_PRELOAD = "preload-thread"
/** An `exec` sends its program's module as well. The Worker still learns nothing of the process. */
export const IMAGE_PRELOAD = "preload-image"

export interface MainPreload {
  readonly type: typeof MAIN_PRELOAD
  readonly lifetime?: LifetimeArm
}

export interface ThreadPreload {
  readonly type: typeof THREAD_PRELOAD
  readonly lifetime?: LifetimeArm
}

export interface ImagePreload {
  readonly type: typeof IMAGE_PRELOAD
  readonly lifetime?: LifetimeArm
  readonly module: WebAssembly.Module
}
