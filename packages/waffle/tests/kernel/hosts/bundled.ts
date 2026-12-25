/** In the place of `kernel/page/bundled.ts`: the build of a test's site puts the runtime's files at its root. */
import type { Sources } from "../../../kernel/page/sources.ts"

const at = (path: string): string => new URL(path, location.href).href
export const BUNDLED: Sources = {
  program: at("/worker.js"),
  lanes: at("/lane-worker.js"),
  runner: at("/runner.js"),
  disk: at("/disk-worker.js"),
  admission: at("/admission-worker.js"),
  forkTool: at("/wafflify.wasm"),
  manifest: at("/programs/manifest.json"),
}
