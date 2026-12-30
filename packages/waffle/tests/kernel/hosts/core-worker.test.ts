/**
 * The Worker in which the suites `contract` and `written` try the kernel's core in a page. In Bun they do without it, and CI runs
 * them only there, so without this nobody would notice that a browser can't load it.
 */
import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { scratchTemplate } from "../../../testing/browser-tmpdir.ts"
import { Core } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"
import { buildScripts, Site } from "../runner/sites.ts"
import type { CoreAnswer, CoreRequest } from "./core-worker.ts"
import { SITE } from "./site-address.ts"

/** Longer than it takes on a busy machine. */
const HANG_MS = 120_000
const site = await mkdtemp(scratchTemplate("core-site-"))
afterAll(() => rm(site, { recursive: true, force: true }))
// `Bun` itself stays in a Worker whatever somebody does, so here it is a name that nobody knows, as in a page.
await buildScripts(Site.Core, site, { define: { Bun: "undefined" } })
const file = join(site, "core-worker.js")
/** The site of a run has the modules beside the page. */
const modules = Bun.serve({
  port: 0,
  fetch: async ({ url }) =>
    new Response(await coreFile(new URL(url).pathname.replace("/core/", ""))),
})
afterAll(() => modules.stop(true))

test("imports nothing, because its file is all that a page has", async () => {
  const scanner = new Bun.Transpiler({ loader: "js" })
  expect(scanner.scanImports(await Bun.file(file).text())).toEqual([])
})

test(
  "loads and answers without anything that only Bun has",
  async () => {
    const worker = new Worker(file, {
      preload: [join(import.meta.dir, "without-bun.ts")],
      env: { ...process.env, [SITE]: modules.url.href },
    })
    try {
      const answer = new Promise<CoreAnswer>((resolve, reject) => {
        worker.onmessage = ({ data }: MessageEvent<CoreAnswer>) => resolve(data)
        worker.onerror = ({ message }) => reject(new Error(message))
      })
      const part = { name: "random programs", core: Core.RUST, part: "random 1" }
      worker.postMessage({ part } satisfies CoreRequest)
      const { text, bad } = await answer
      expect(bad).toEqual([])
      expect(text).toContain("random steps")
    } finally {
      worker.terminate()
    }
  },
  HANG_MS,
)
