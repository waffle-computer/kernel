/** `runtime.registerAdapter`: names for the JavaScript that programs bring along. */
import type { PageAdapter } from "../../../lane/adapters.ts"
import { closePort } from "../../../lane/ports.ts"
import type { AdapterOptions } from "../../types/programs.ts"
import type { Page } from "../page.ts"

type Connect = NonNullable<AdapterOptions["connect"]>

export class Adapters {
  private readonly named = new Map<string, PageAdapter>()
  constructor(
    private readonly ending: Page["ending"],
    private readonly isInPage: boolean,
  ) {}

  /** Loads nothing. Its release only frees the name: a program that was registered with the adapter keeps it. */
  readonly register = (
    name: string,
    module: string | URL,
    { connect }: AdapterOptions = {},
  ): (() => void) => {
    if (!this.isInPage)
      throw new Error(
        "Programs with JavaScript of their own need a page. Node and Bun can't run them",
      )
    this.ending.mustGoOn()
    if (typeof name !== "string" || name === "") throw new TypeError("An adapter needs a name")
    if (this.named.has(name)) throw new Error(`Adapter already registered: ${name}`)
    if (typeof module === "function")
      throw new TypeError(`Adapter ${name} needs the address of its module, not a function`)
    // As the browser reads the URL of a Worker.
    const { href: url } = new URL(module, globalThis.document?.baseURI)
    const adapter = { name, url, connect: connect && this.untilTheEnd(connect) }
    this.named.set(name, adapter)
    return () => {
      if (this.named.get(name) === adapter) this.named.delete(name)
    }
  }
  /** A page that disposes its runtime hears nothing more from its programs, and of none that starts meanwhile. All are being ended. */
  private untilTheEnd(connect: Connect): Connect {
    const { ending } = this
    return (program) => {
      if (ending.hasBegun) return
      const { port, ended } = program
      const close = (): void => closePort(port)
      ending.signal.addEventListener("abort", close, { once: true, signal: ended })
      connect(program)
    }
  }
  of(name: string): PageAdapter {
    const adapter = this.named.get(name)
    if (!adapter) throw new Error(`Unknown adapter: ${name}`)
    return adapter
  }
}
