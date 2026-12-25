/** An `on…` property of something that has events: a listener that can be exchanged, and keeps the place of the first one. */
type Listener<E extends Event> = (event: E) => unknown

export class Handler<E extends Event> {
  private current: Listener<E> | null = null
  private isListening = false
  constructor(
    private readonly target: EventTarget,
    private readonly type: string,
  ) {}
  get(): Listener<E> | null {
    return this.current
  }
  set(listener: Listener<E> | null): void {
    this.current = listener
    if (this.isListening) return
    this.isListening = true
    this.target.addEventListener(this.type, (event) => this.current?.(event as E))
  }
}
