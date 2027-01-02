/** Where the runtime's own files come from: from the app's bundler, or from one folder, under these names. */
import type { WorkerSource } from "../../browser/worker/source.ts"
import { CORE_FILE, LANES_FILE } from "../core/source.ts"
import { BUNDLED } from "./bundled.ts"

const PROGRAM = "worker.js"
const LANES = "lane-worker.js"
const RUNNER = "runner.js"
const DISK = "disk-worker.js"
const DISPLAY = "display-worker.js"
const ADMISSION = "admission-worker.js"
const FORK_TOOL = "wafflify.wasm"
const MANIFEST = "programs/manifest.json"

export interface WorkerSources {
  readonly program: WorkerSource
  /** Answers the calls of all programs that run JavaScript in their realm. */
  readonly lanes: WorkerSource
  /** Runs one of those programs. */
  readonly runner: WorkerSource
  readonly disk: WorkerSource
  /** Shows pictures, and serves the graphics card. */
  readonly display: WorkerSource
}
/** Every address is absolute, because a Worker would read a relative one in its own way. */
export interface Sources extends WorkerSources {
  /** Checks large programs. A Worker starts this one, so nobody can give a function for it. */
  readonly admission: string | undefined
  /** Where a Worker finds a file that only it needs. Undefined where a bundler has given it the address. */
  readonly folder: string | undefined
  /** Makes what forked processes go on in, for programs that the build has not prepared. */
  readonly forkTool: () => string
  /** The kernel and the part loaded with the first lane. */
  readonly core: () => string
  readonly laneCore: () => string
  /** Says which programs the system has. Their files lie beside it. */
  readonly manifest: string | undefined
}
/**
 * `workers` has those that the page starts in its own way. Without a folder the others are the bundler's. Throws when the page can't
 * start Workers from `folder`.
 */
export function sourcesOf(
  folder?: string | URL,
  workers: Partial<WorkerSources> = {},
  page: PageAddress = thisPage(),
): Sources {
  const others = folder === undefined ? BUNDLED : filesIn(folderAt(folder, page))
  return {
    ...others,
    program: workers.program ?? others.program,
    lanes: workers.lanes ?? others.lanes,
    runner: workers.runner ?? others.runner,
    disk: workers.disk ?? others.disk,
    display: workers.display ?? others.display,
  }
}
function filesIn(folder: URL): Sources {
  const file = (name: string): string => new URL(name, folder).href
  return {
    program: file(PROGRAM),
    lanes: file(LANES),
    runner: file(RUNNER),
    disk: file(DISK),
    display: file(DISPLAY),
    admission: file(ADMISSION),
    folder: folder.href,
    forkTool: () => file(FORK_TOOL),
    core: () => file(CORE_FILE),
    laneCore: () => file(LANES_FILE),
    manifest: file(MANIFEST),
  }
}
function folderAt(folder: string | URL, { address, origin }: PageAddress): URL {
  const base = new URL(folder, address)
  if (!base.pathname.endsWith("/")) base.pathname += "/"
  if (origin === undefined || base.origin === origin) return base
  throw new TypeError(
    `files is on ${base.origin}, but a browser starts Workers only from the page's own origin, ${origin}`,
  )
}
interface PageAddress {
  /** Every relative address of the page begins there. */
  readonly address: string
  /** Undefined where there is no browser, as in a test. */
  readonly origin: string | undefined
}
const thisPage = (): PageAddress => ({
  address: globalThis.document?.baseURI ?? globalThis.location?.href ?? "file:///",
  origin: globalThis.origin,
})
