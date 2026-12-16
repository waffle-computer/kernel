import { PageSignal, type PageLifecycleSource } from "../../vfs/ownership/page-lifecycle.js"

/** A page whose visibility and back/forward cache transitions the test drives. */
export class DrivenPage implements PageLifecycleSource {
  private listener: ((signal: PageSignal) => void) | undefined

  constructor(private shown = true) {}

  visible(): boolean {
    return this.shown
  }

  listen(listener: (signal: PageSignal) => void): void {
    this.listener = listener
  }

  emit(...signals: PageSignal[]): void {
    for (const signal of signals) {
      if (signal === PageSignal.Hidden) this.shown = false
      if (signal === PageSignal.Visible) this.shown = true
      this.listener?.(signal)
    }
  }
}
