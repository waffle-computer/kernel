import {
  OriginPage,
  PageEventType,
  type PageEvent,
} from "../../../../tools/waffle-sim/origin/page.ts"
import { PageSignal, type PageLifecycleSource } from "../../vfs/ownership/page-lifecycle.js"

/** A page whose visibility and back/forward cache transitions the test drives. */
export class DrivenPage implements PageLifecycleSource {
  private readonly page: OriginPage

  constructor(hidden = false) {
    this.page = new OriginPage(hidden ? "hidden" : "visible")
  }

  hidden(): boolean {
    return this.page.visibilityState === "hidden"
  }

  listen(listener: (signal: PageSignal) => void): void {
    this.page.listen((event) => {
      const signal = this.signalOf(event)
      if (signal !== undefined) listener(signal)
    })
  }

  emit(...signals: PageSignal[]): void {
    for (const signal of signals) this.fire(signal)
  }

  private fire(signal: PageSignal): void {
    switch (signal) {
      case PageSignal.Hidden:
        return this.page.setVisibility("hidden")
      case PageSignal.Visible:
        return this.page.setVisibility("visible")
      case PageSignal.Stashed:
        return this.page.stash()
      case PageSignal.Restored:
        return this.page.restore()
      case PageSignal.Focused:
        return this.page.focus()
    }
  }

  /** What the runtime calls `event`, as its own page listeners read it. */
  private signalOf({ type, persisted }: PageEvent): PageSignal | undefined {
    switch (type) {
      case PageEventType.VisibilityChange:
        return this.hidden() ? PageSignal.Hidden : PageSignal.Visible
      case PageEventType.PageHide:
        return persisted ? PageSignal.Stashed : undefined
      case PageEventType.PageShow:
        return persisted ? PageSignal.Restored : undefined
      case PageEventType.Focus:
        return PageSignal.Focused
    }
  }
}
