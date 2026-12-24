/** What `openTerminal` answers. It can be used at once, and the terminal behind it is made as soon as the system runs. */
import type { Size } from "../../own/terminals.ts"
import type { Screen } from "../../../terminals/screen.ts"
import { Typed } from "../../../terminals/typed.ts"
import type { RuntimeTerminal } from "../../types/terminals.ts"
import type { Page } from "../page.ts"
import { checked } from "./size.ts"

const Over = { CLOSED: "Terminal is closed", DISPOSED: "Runtime is disposed" } as const
type Output = ReadableStreamDefaultController<Uint8Array>

/** The terminals behind the objects that pages have. */
const held = new WeakMap<object, HeldTerminal>()
export const heldAs = (handle: unknown): HeldTerminal | undefined =>
  typeof handle === "object" && handle !== null ? held.get(handle) : undefined

export class HeldTerminal {
  readonly handle: RuntimeTerminal
  /** Settled with nothing when it was over before that. */
  readonly opened: Promise<Screen | undefined>
  private isClaimed = false
  private readonly typed = new Typed()
  private screen: Screen | undefined
  /** Why nobody can use it any more. */
  private over: Error | undefined
  /** As long as the output has neither ended nor been cancelled. */
  private output: Output | undefined

  constructor(
    private readonly page: Page,
    private size: Size,
  ) {
    page.ending.signal.addEventListener("abort", this.dispose)
    this.opened = this.open()
    const output = new ReadableStream<Uint8Array>(
      {
        start: (controller) => void (this.output = controller),
        pull: () => this.pull(),
        cancel: () => void (this.output = undefined),
      },
      // Nothing is taken from the kernel before somebody wants it.
      { highWaterMark: 0 },
    )
    this.handle = Object.freeze<RuntimeTerminal>({
      output,
      write: (bytes) => this.write(bytes),
      writable: () => this.writable(),
      resize: (cols, rows) => this.resize(checked(cols, rows)),
      close: () => this.end(new Error(Over.CLOSED)),
    })
    held.set(this.handle, this)
  }
  belongsTo(page: Page): boolean {
    return this.page === page
  }
  /** For a command that is about to start on it. False when another one is. After its start the kernel knows whose it is. */
  claim(): boolean {
    if (this.isClaimed) return false
    this.isClaimed = true
    return true
  }
  unclaim(): void {
    this.isClaimed = false
  }
  /** For whatever needs a terminal that can still be used. */
  mustGoOn(): void {
    if (this.over) throw this.over
  }

  private async open(): Promise<Screen | undefined> {
    try {
      const { process } = await this.page.started
      const terminals = await process.terminals()
      if (this.over) return undefined
      const { size } = this
      const screen = await terminals.open(size, this.typed)
      if (this.over) {
        screen.close()
        return undefined
      }
      if (this.size !== size) screen.resize(this.size.rows, this.size.cols)
      this.screen = screen
      // A key may have come since the screen looked for some.
      screen.typed()
      return screen
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
      return undefined
    }
  }
  private write(bytes: Uint8Array): number {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Terminal write expects a Uint8Array")
    this.mustGoOn()
    const count = this.typed.add(bytes)
    if (count > 0) this.screen?.typed()
    return count
  }
  private async writable(): Promise<void> {
    this.mustGoOn()
    await this.typed.room()
    this.mustGoOn()
  }
  private async pull(): Promise<void> {
    const screen = await this.opened
    const bytes = await screen?.read()
    if (bytes) this.output?.enqueue(bytes)
  }
  private resize(size: Size): void {
    if (this.over) return
    this.size = size
    this.screen?.resize(size.rows, size.cols)
  }

  private readonly dispose = (): void => this.end(new Error(Over.DISPOSED))
  private end(over: Error): void {
    if (!this.letGo(over)) return
    this.output?.close()
    this.output = undefined
  }
  /** It never came to be. */
  private fail(error: Error): void {
    if (!this.letGo(error)) return
    this.output?.error(error)
    this.output = undefined
  }
  /** False when it was over before. */
  private letGo(over: Error): boolean {
    if (this.over) return false
    this.over = over
    this.page.ending.signal.removeEventListener("abort", this.dispose)
    this.typed.end()
    this.screen?.close()
    return true
  }
}
