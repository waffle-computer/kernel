import { PageSignal, type PageLifecycleSource } from "../../vfs/ownership/page-lifecycle.js"

/** A page whose visibility and back/forward cache transitions the test drives. */
export class DrivenPage implements PageLifecycleSource {
  private listener: ((signal: PageSignal) => void) | undefined

  constructor(private hiddenNow = false) {}

  hidden(): boolean {
    return this.hiddenNow
  }

  listen(listener: (signal: PageSignal) => void): void {
    this.listener = listener
  }

  emit(...signals: PageSignal[]): void {
    for (const signal of signals) {
      if (signal === PageSignal.Hidden || signal === PageSignal.Visible)
        this.hiddenNow = signal === PageSignal.Hidden
      this.listener?.(signal)
    }
  }
}
