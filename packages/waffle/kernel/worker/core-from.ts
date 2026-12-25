/**
 * How a Worker makes its core of the modules that the page has sent. The Workers that ship have no JavaScript for the core in Rust,
 * because their pages don't ask for it yet. Those that a site builds for that core have another file in the place of this one.
 */
import type { CoreModules } from "../core.ts"
import type { HostOptions } from "./options.ts"

export function coreFrom(modules: CoreModules | undefined): HostOptions["core"] {
  if (modules) throw new Error("this Worker was built without the core in Rust")
  return undefined
}
