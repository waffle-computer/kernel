/** `runtime.registerAdapter`: names for the JavaScript that programs bring along. */
import type { PageAdapter } from "../../../lane/adapters.ts"
import type { AdapterOptions } from "../../types/programs.ts"
import type { Page } from "../page.ts"

type Connect = NonNullable<AdapterOptions["connect"]>

export class Adapters {
  private readonly named = new Map<string, PageAdapter>()
  constructor(private readonly ending: Page["ending"]) {}

  /** Loads nothing. Its release only frees the name: a program that was registered with the adapter keeps it. */
  readonly register = (
    name: string,
    module: string | URL,
    { connect }: AdapterOptions = {},
  ): (() => void) => {
    this.ending.mustGoOn()
    if (typeof name !== "string" || name === "") throw new TypeError("An adapter needs a name")
    if (this.named.has(name)) throw new Error(`Adapter already registered: ${name}`)
    // As the browser reads the URL of a Worker.
    const { href: url } = new URL(module, globalThis.document?.baseURI)
    const adapter = { name, url, connect: connect && this.untilTheEnd(connect) }
    this.named.set(name, adapter)
    return () => {
      if (this.named.get(name) === adapter) this.named.delete(name)
    }
  }
  /** A page that disposes its runtime hears of no program that starts meanwhile. Those are being ended. */
  private untilTheEnd(connect: Connect): Connect {
    return (program) => {
      if (!this.ending.hasBegun) connect(program)
    }
  }
  of(name: string): PageAdapter {
    const adapter = this.named.get(name)
    if (!adapter) throw new Error(`Unknown adapter: ${name}`)
    return adapter
  }
}
