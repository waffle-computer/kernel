/** The page's own reads of files of which programs could have mapped parts, for a page in a test. */
import type { PageInRust } from "../../../kernel/core.ts"
import { PageBuffers } from "../../../kernel/shared-memory/delivery/page.ts"
import { serveFiles } from "../../../kernel/shared-memory/files/page.ts"

/** It only reads, so it never has to tell a program of new bytes. */
export function readThrough(core: PageInRust, buffers: PageBuffers): void {
  serveFiles(core, buffers, () => (_caller, _part, buffer, brings) => ({
    buffer,
    brings,
    raise() {
      throw new Error("a read has published something")
    },
  }))
}
/** The same where no program maps anything, so no memory is delivered to anybody. */
export function readWithoutMappings(core: PageInRust): void {
  const nobody = new PageBuffers(core, undefined, {
    all: () => [],
    current: () => false,
    wake() {},
    failed: (error) => reportError(error),
  })
  readThrough(core, nobody)
}
