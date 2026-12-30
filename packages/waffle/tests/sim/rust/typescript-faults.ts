/** These faults change the suite programs and are outside the Rust module. Each must trip a guard. */
import { join } from "node:path"
import { ThreadProperty } from "../engine.ts"
import { fault, Source } from "../lock/changes.ts"
import type { SeedFault } from "../seed-tests.ts"

const PARTS = join(import.meta.dir, "..", "parts")
const TERMINAL = join(PARTS, "terminal", "page.ts")
const TAKE = "a lock outside awaitLock"
const guarded = (
  name: string,
  operation: string,
  file: string,
  find: string,
  replace: string,
): SeedFault => ({
  ...fault(name, ThreadProperty.NO_ERROR, file, find, replace),
  expectedCause: `Error: the core in Rust left ${operation} to TypeScript`,
})

export const InTypeScript = {
  PAGE_CHANGE: guarded(
    "changed-one-turn-later",
    "a lock through whenTaken",
    Source.TURNS,
    "    if (this.rust) return this.rust.make(call)\n",
    `    if (this.rust) return this.lock.whenTaken(async () => {
      await Promise.resolve()
      return this.changes()
    })
`,
  ),
  WAITER: guarded(
    "waiter-reads-with-the-lock-in-typescript",
    TAKE,
    Source.TURNS,
    "  return () => pair.change()\n",
    `  return () => {
    kernel.update(() => kernel.words[FIRST])
    pair.change()
  }
`,
  ),
  PIPE: guarded(
    "closes-in-typescript",
    TAKE,
    join(PARTS, "host.ts"),
    "    return this.core.close(slot, fd)!\n",
    `    const { core, kernel } = this
    kernel.core = undefined
    const answer = kernel.close(slot, fd)
    kernel.core = core
    return answer
`,
  ),
  FAST: guarded(
    "page-frees-files-in-typescript",
    "a change of a file",
    join(PARTS, "fast", "fast-program.ts"),
    "(wasm ? freeDeleted(kernel, LAST_LOCK_MS) : files.reapLater())",
    "files.lock.whenTaken(() => files.end())",
  ),
  PAGE_FAST: guarded(
    "page-closes-with-a-fast-call-in-typescript",
    "a fast call of the page",
    join(PARTS, "fast", "fast-program.ts"),
    "  if (plan.givesUp) return giveUp(tables, context)\n",
    `  fastCallsFor(tables, PAGES_ROW).close(COPY)
  if (plan.givesUp) return giveUp(tables, context)
`,
  ),
  DISMISS: guarded(
    "page-dismisses-workers-in-typescript",
    TAKE,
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
  TERMINAL: guarded(
    "page-looks-with-the-lock-in-typescript",
    "a lock through whenTaken",
    TERMINAL,
    "    if (!look) return void (await",
    "    if (!look || kernel.pageCore) return void (await",
  ),
  TRY_UPDATE: guarded(
    "page-tries-to-read-the-terminal-in-typescript",
    "a nonblocking lock",
    TERMINAL,
    "    const words = await kernel.whenFree(() => look(ROW, T.Rules))",
    `    if (kernel.tryUpdate(() => read(kernel, ROW))) return
    const words = await kernel.whenFree(() => look(ROW, T.Rules))`,
  ),
} as const
