/** Takes away what Bun has and the Worker of a page hasn't, so that a script in Bun loads only what loads there too. */
import { SITE } from "./site-address.ts"

const ONLY_IN_BUN = ["Buffer", "process", "global", "setImmediate", "clearImmediate"]
/** In a page a path belongs to the server that the page came from. */
const site = process.env[SITE]
const anywhere = globalThis.fetch
globalThis.fetch = Object.assign((path: string) => anywhere(new URL(path, site)), anywhere)

for (const name of ONLY_IN_BUN) {
  if (!Reflect.deleteProperty(globalThis, name)) throw new Error(`nobody can take away ${name}`)
}
