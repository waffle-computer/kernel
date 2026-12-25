/** A page's window and document, as far as the kernel listens to them. */
import type { BrowserGlobals } from "../../engine.ts"

type Hear = (event: object) => void
interface Listener {
  readonly name: string
  readonly hear: Hear
}
/** The browser sends these itself, so a script can't make one. */
class PageTransitionEvent {
  readonly isTrusted = true
  constructor(readonly persisted: boolean) {}
}

export class PageWindow {
  private readonly listeners = new Set<Listener>()
  private isLeft = false
  constructor(private hidden: boolean) {}

  /** In the page's own eyes. */
  get isHidden(): boolean {
    return this.hidden
  }

  /** Nobody looks at the page, or it was left. */
  get isAway(): boolean {
    return this.hidden || this.isLeft
  }
  /** How many listen. */
  get listening(): number {
    return this.listeners.size
  }
  see(isHidden: boolean): void {
    this.hidden = isHidden
    this.fire("visibilitychange", { isTrusted: true })
  }
  /** `persisted`: the browser keeps the page, or had kept it. */
  leave(persisted: boolean): void {
    this.isLeft = true
    this.fire("pagehide", new PageTransitionEvent(persisted))
  }
  restore(): void {
    this.isLeft = false
    this.fire("pageshow", new PageTransitionEvent(true))
  }
  private fire(name: string, event: object): void {
    for (const listener of Array.from(this.listeners))
      if (listener.name === name && this.listeners.has(listener)) listener.hear(event)
  }

  globals(): Pick<BrowserGlobals, "PageTransitionEvent" | "addEventListener" | "document"> {
    const isHidden = (): boolean => this.hidden
    const addEventListener = (
      name: string,
      hear: Hear,
      { signal }: { readonly signal?: AbortSignal } = {},
    ): void => {
      const listener = { name, hear }
      this.listeners.add(listener)
      signal?.addEventListener("abort", () => this.listeners.delete(listener), { once: true })
    }
    const removeEventListener = (name: string, hear: Hear): void => {
      for (const listener of Array.from(this.listeners))
        if (listener.name === name && listener.hear === hear) this.listeners.delete(listener)
    }
    return {
      PageTransitionEvent,
      addEventListener,
      document: {
        addEventListener,
        removeEventListener,
        get hidden() {
          return isHidden()
        },
        get visibilityState() {
          return isHidden() ? "hidden" : "visible"
        },
      },
    }
  }
}
