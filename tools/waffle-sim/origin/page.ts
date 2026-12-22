/** The events a page's document and window fire as the user leaves it and comes back. */
export const PageEventType = Object.freeze({
  VisibilityChange: "visibilitychange",
  PageHide: "pagehide",
  PageShow: "pageshow",
  Focus: "focus",
} as const)
export type PageEventType = (typeof PageEventType)[keyof typeof PageEventType]

export interface PageEvent {
  readonly type: PageEventType
  /** A `pagehide` into, or a `pageshow` out of, the back/forward cache. */
  readonly persisted: boolean
}

/** A page's visibility and its moves in and out of the back/forward cache, driven by its owner. */
export class OriginPage {
  private readonly listeners = new Set<(event: PageEvent) => void>()

  constructor(private state: DocumentVisibilityState = "visible") {}

  get visibilityState(): DocumentVisibilityState {
    return this.state
  }

  listen(listener: (event: PageEvent) => void): void {
    this.listeners.add(listener)
  }

  /** Fires `visibilitychange` even when nothing changed, so a caller can repeat one. */
  setVisibility(state: DocumentVisibilityState): void {
    this.state = state
    this.fire(PageEventType.VisibilityChange)
  }

  /** The page goes into the back/forward cache. */
  stash(): void {
    this.fire(PageEventType.PageHide, true)
  }

  /** The page comes out of the back/forward cache. */
  restore(): void {
    this.fire(PageEventType.PageShow, true)
  }

  /** The user comes back to the page's window. */
  focus(): void {
    this.fire(PageEventType.Focus)
  }

  private fire(type: PageEventType, persisted = false): void {
    for (const listener of Array.from(this.listeners)) listener({ type, persisted })
  }
}
