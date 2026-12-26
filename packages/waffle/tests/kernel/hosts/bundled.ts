/** In the place of `kernel/page/bundled.ts`: the build of a test's site puts the runtime's files at its root. */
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
  forkTool: () => at("/wafflify.wasm"),
  manifest: at("/programs/manifest.json"),
}
