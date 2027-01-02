/** The runtime's own files, where the app's bundler puts them. It finds each address here, and makes a file of what that leads to. */
import { ownScript } from "../worker/script/own.ts"
import type { Sources } from "./sources.ts"

/**
 * One function for each Worker, because one that has begun early is found by its function. A bundler reads all of this without running
 * it, so every address stays where it is used, and `type` stays a plain word. Nothing asks for an address while this file loads: a
 * classic script has no `import.meta.url`, and names its files with the option `files`.
 */
export const BUNDLED: Sources = {
  program: ownScript(
    () => new Worker(new URL("../worker/worker.ts", import.meta.url), { type: "module" }),
  ),
  lanes: ownScript(
    () => new Worker(new URL("../lane/worker.ts", import.meta.url), { type: "module" }),
  ),
  runner: ownScript(
    () => new Worker(new URL("../lane/runner.ts", import.meta.url), { type: "module" }),
  ),
  disk: ownScript(
    () => new Worker(new URL("./disk-worker.ts", import.meta.url), { type: "module" }),
  ),
  display: ownScript(
    () =>
      new Worker(new URL("../../browser/display/service-worker.ts", import.meta.url), {
        type: "module",
      }),
  ),
  // A Worker for programs starts it, and has the address itself. So it is with the files that only such a Worker needs.
  admission: undefined,
  folder: undefined,
  forkTool: () => new URL("../../interrupt/wafflify.wasm", import.meta.url).href,
  core: () => new URL("../core/kernel.wasm", import.meta.url).href,
  laneCore: () => new URL("../core/kernel-lanes.wasm", import.meta.url).href,
  // An app installs its programs.
  manifest: undefined,
}
