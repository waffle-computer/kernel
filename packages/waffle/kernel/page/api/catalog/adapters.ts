/** `runtime.registerAdapter`: names for the JavaScript that programs bring along. */
import type { PageAdapter } from "../../../lane/adapters.ts"
import type { Page } from "../page.ts"

export class Adapters {
  private readonly named = new Map<string, PageAdapter>()
  constructor(
    private readonly ending: Page["ending"],
    private readonly isInPage: boolean,
  ) {}

  /** Loads nothing. Its release only frees the name: a program that was registered with the adapter keeps it. */
  readonly register = (name: string, module: string | URL): (() => void) => {
    if (!this.isInPage)
      throw new Error(
        "Programs with JavaScript of their own need a page. Node and Bun can't run them",
      )
    this.ending.mustGoOn()
    if (typeof name !== "string" || name === "") throw new TypeError("An adapter needs a name")
    if (this.named.has(name)) throw new Error(`Adapter already registered: ${name}`)
    // As the browser reads the URL of a Worker.
    const adapter = { name, url: new URL(module, globalThis.document?.baseURI).href }
    this.named.set(name, adapter)
    return () => {
      if (this.named.get(name) === adapter) this.named.delete(name)
    }
  }
  of(name: string): PageAdapter {
    const adapter = this.named.get(name)
    if (!adapter) throw new Error(`Unknown adapter: ${name}`)
    return adapter
  }
}
