/**
 * Changes that TypeScript makes by itself in a run on the core in Rust. Both cores keep the same rules, so only the look at who makes a
 * change finds these, see `useRust` in `core.ts`. They are in the programs of the suites, and in no module.
 */
import { join } from "node:path"
import { ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"

const { NO_ERROR } = ThreadProperty
const PARTS = join(import.meta.dir, "..", "parts")

export const InTypeScript = {
  PIPE: fault(
    "closes-in-typescript",
    NO_ERROR,
    join(PARTS, "host.ts"),
    "    return this.core.close(slot, fd)!\n",
    `    const { core, kernel } = this
    kernel.core = undefined
    const answer = kernel.close(slot, fd)
    kernel.core = core
    return answer
`,
  ),
  FAST: fault(
    "page-frees-files-in-typescript",
    NO_ERROR,
    join(PARTS, "fast", "fast-program.ts"),
    "(wasm ? freeDeleted(kernel, LAST_LOCK_MS) : files.reapLater())",
    "files.lock.whenTaken(() => files.end())",
  ),
  DISMISS: fault(
    "page-dismisses-workers-in-typescript",
    NO_ERROR,
    join(PARTS, "host.ts"),
    "    this.core.dismissAll()\n",
    `    const { kernel } = this
    const { pageCore } = kernel
    kernel.pageCore = undefined
    try {
      kernel.dismissAll()
    } finally {
      kernel.pageCore = pageCore
    }
`,
  ),
  TERMINAL: fault(
    "page-looks-with-the-lock-in-typescript",
    NO_ERROR,
    join(PARTS, "terminal", "page.ts"),
    "    if (!look) return void (await",
    "    if (!look || kernel.pageCore) return void (await",
  ),
} as const
