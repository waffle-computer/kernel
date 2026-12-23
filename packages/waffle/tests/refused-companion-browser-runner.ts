import assert from "node:assert/strict"
import { EIO } from "../core/control/errno.js"
import { buildFirstForkGuest } from "./fixtures/first-fork-guest.js"
import { refusedCompanionDriver } from "./fixtures/refused-companion.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

// What the guest and the page see when the browser refuses a companion, per engine. The page gets
// a driver with the real functions that builds an invalid module.
const RUNS = 2
const PREFIX = "CompanionRefusedError: fork: the browser refused the companion Wafflify built: "
const guest = await buildFirstForkGuest(0)
const driver = await refusedCompanionDriver()

await runIsolatedPages({
  label: "refused-companion-browser",
  port: 0,
  sources: { "/tests.js": "refused-companion-browser.ts", ...runtimeHostRoutes },
  route(path, headers) {
    if (path === "/guest.json") return Response.json(guest.receipt, { headers })
    if (path === "/guest.wasm") return new Response(guest.bytes, { headers })
    if (path !== "/wafflify.wasm") return undefined
    return new Response(driver, { headers: { ...headers, "Content-Type": "application/wasm" } })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page) {
    const reports = await page.evaluate(async (runs) => {
      const path = "/tests.js"
      const fixture: typeof import("./refused-companion-browser.js") = await import(path)
      const receipt = await (await fetch("/guest.json")).json()
      const bytes = new Uint8Array(await (await fetch("/guest.wasm")).arrayBuffer())
      return fixture.runRefusedForks({ bytes, receipt }, runs)
    }, RUNS)
    assert.equal(reports.length, RUNS)
    for (const { errors, ...report } of reports) {
      // The program ran on after its fork failed, and exited with the errno it got.
      assert.deepEqual(report, { code: EIO, fromCompiler: true, wafflifyMemories: 0 })
      assert.equal(errors.length, 1)
      const [error] = errors
      assert.ok(error!.startsWith(PREFIX) && error!.length > PREFIX.length, error)
    }
    // The second fork got the same error, so nothing of the first one was kept.
    assert.deepEqual(reports[1], reports[0])
    return { error: reports[0]!.errors[0] }
  },
})
