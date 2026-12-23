/**
 * A turn of this Worker's event loop, sooner than a timer gives one. When WebKit's network process ends, every message
 * channel falls silent, also one inside a Worker, and no event says so. So a timer looks whether the turn came.
 */
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"

const LATE_MS = 50

export class Turns {
  private channel = new MessageChannelConstructor()
  private watch: ReturnType<typeof setTimeout> | undefined
  /** Turns asked for, and how many of them had been asked for when the last one came. */
  private asked = 0
  private done = 0

  constructor(private readonly onTurn: () => void) {
    this.listen()
  }
  ask(): void {
    this.asked++
    this.channel.port2.postMessage(0)
    this.lookLater()
  }
  close(): void {
    clearTimeout(this.watch)
    this.channel.port1.close()
  }

  private listen(): void {
    this.channel.port1.onmessage = () => this.turn()
  }
  private turn(): void {
    this.done = this.asked
    this.onTurn()
  }
  /** One timer for all turns that are asked for while it runs. */
  private lookLater(): void {
    if (this.watch !== undefined) return
    const { asked } = this
    this.watch = setTimeout(() => {
      this.watch = undefined
      if (this.done === this.asked) return
      if (this.done >= asked) return this.lookLater()
      this.channel.port1.close()
      this.channel = new MessageChannelConstructor()
      this.listen()
      this.turn()
    }, LATE_MS)
  }
}
