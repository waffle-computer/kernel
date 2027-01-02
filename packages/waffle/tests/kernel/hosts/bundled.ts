/** In the place of `kernel/page/bundled.ts`: the build of a test's site puts the runtime's files at its root. */
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import type { Sources } from "../../../kernel/page/sources.ts"

// A document without an address of its own has the one of the page around it.
const at = (path: string): string => new URL(path, document.baseURI).href
export const BUNDLED: Sources = {
  program: at("/worker.js"),
  lanes: at("/lane-worker.js"),
  runner: at("/runner.js"),
  disk: at("/disk-worker.js"),
  display: at("/display-worker.js"),
  admission: at("/admission-worker.js"),
  folder: at("/"),
  forkTool: () => at("/wafflify.wasm"),
  core: () => at(`/${CORE_FILE}`),
  laneCore: () => at(`/${LANES_FILE}`),
  manifest: at("/programs/manifest.json"),
}
