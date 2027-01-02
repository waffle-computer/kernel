/** A descriptor that several may need at once: the service by its ID, a message on its way, and a reader of pixels. */

/** Lets go of it. The second time nothing happens. Settled when it is closed, if this was the last one. */
export type LetGo = () => Promise<void>

export class Held {
  private pins = 0

  constructor(
    readonly fd: number,
    private readonly close: () => Promise<void>,
  ) {}

  /** It stays open under its number until this one lets go. Only for somebody who knows that it is open. */
  pin(): LetGo {
    this.pins++
    let gone: Promise<void> | undefined
    return () => (gone ??= this.unpin())
  }
  private async unpin(): Promise<void> {
    this.pins--
    if (this.pins === 0) await this.close()
  }
}
