/** Takes away what Bun has and the Worker of a page hasn't, so that a script in Bun loads only what loads there too. */
const ONLY_IN_BUN = ["Buffer", "process", "global", "setImmediate", "clearImmediate"]

for (const name of ONLY_IN_BUN) {
  if (!Reflect.deleteProperty(globalThis, name)) throw new Error(`nobody can take away ${name}`)
}
