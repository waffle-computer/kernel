import type { modules } from "./modules.ts"

type Modules = typeof modules

/** What one feature adds. All parts are optional. Each may run several times, because a page can have several systems. */
export interface Feature {
  /** Its tables, once for each kernel, before anything uses that kernel. They lie in the words that it leaves to features. */
  readonly tables?: Modules["kernel"][number]
  /** Its calls, once for each kernel in a Worker that runs programs. */
  readonly calls?: Modules["calls"][number]
  /** Its imports by name, once for each program that starts. Only those that the program asks for are used. */
  readonly imports?: Modules["imports"][number]
}
