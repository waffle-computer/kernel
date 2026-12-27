/** Which calls of the page's files TypeScript makes, for tests where Rust has to make all of them. */
import { spyOn } from "bun:test"
import type { PageFiles } from "../../../kernel/page/page-files.ts"
import { Files } from "../core.ts"

/** The store's calls that look at a file or change one. The page's own files take some of them to Rust before they come here. */
const CALLS = [
  "awaitNames",
  "chmod",
  "chmodOpen",
  "chown",
  "close",
  "fstat",
  "hold",
  "link",
  "mkdir",
  "open",
  "pathNow",
  "pathOf",
  "pend",
  "read",
  "readNext",
  "readdir",
  "readlink",
  "rename",
  "rmdir",
  "seek",
  "stat",
  "symlink",
  "truncate",
  "unlink",
  "utimes",
  "write",
  "writeNext",
] as const

interface Watched {
  readonly name: string
  readonly spy: {
    readonly mock: { readonly contexts: readonly unknown[] }
    mockRestore(): void
  }
}
/** A file of tests has one of these, and calls `end` after each test. */
export class InTypeScript {
  private spies: readonly Watched[] = []
  private files: unknown

  /** Notes what these files do from now on. */
  watch(files: PageFiles): void {
    this.end()
    this.files = files
    this.spies = CALLS.map((name) => ({ name, spy: spyOn(Files.prototype, name) }))
  }
  /** The names of the calls that TypeScript has made since. */
  made(): string[] {
    const { files, spies } = this
    const isTheirs = (made: unknown): boolean => made === files
    return spies.filter(({ spy }) => spy.mock.contexts.some(isTheirs)).map(({ name }) => name)
  }
  end(): void {
    for (const { spy } of this.spies) spy.mockRestore()
    this.spies = []
  }
}
