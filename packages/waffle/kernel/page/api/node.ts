/** The runtime without a page, under Node and Bun. Folders of the computer come in as mounts. */
import { notBuiltLater } from "./not-built.ts"
import type { StartMachine } from "./page.ts"

/** The same as `startMachine` for a page, with the host's own Workers and files. */
export const startOnHost: StartMachine = notBuiltLater("a runtime without a page")
