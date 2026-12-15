import { compilePid1BootBrowserGuests } from "./fixtures/pid1-boot-browser-guests.js"
import type { Pid1BootBrowserApi, Pid1BootBrowserReport } from "./fixtures/pid1-boot-browser-e2e.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

const compiledGuests = await compilePid1BootBrowserGuests()
const targetEngines = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)

await runIsolatedPages({
  label: "pid1-boot-browser",
  port: 0,
  sources: {
    "/pid1-boot-e2e.js": "fixtures/pid1-boot-browser-e2e.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
  },
  route(requestPath, headers) {
    if (requestPath === "/pid1-boot-guests.json") {
      return Response.json(Object.keys(compiledGuests), { headers })
    }
    if (!requestPath.startsWith("/pid1-boot-bin/")) return undefined
    const binary = compiledGuests[requestPath.slice("/pid1-boot-bin".length)]
    return binary ? new Response(binary, { headers }) : undefined
  },
  names: targetEngines,
  persistentEngines: ["webkit"],
  async evaluate(page) {
    const report: Pid1BootBrowserReport = await page.evaluate(async () => {
      const modUrl = "/pid1-boot-e2e.js"
      await import(modUrl)
      const e2e = (globalThis as { __wafflePid1Boot?: Pid1BootBrowserApi }).__wafflePid1Boot
      if (!e2e) throw new Error("pid1-boot-browser-e2e did not register __wafflePid1Boot")
      const manifest = (await (await fetch("/pid1-boot-guests.json")).json()) as string[]
      const guests: Record<string, Uint8Array<ArrayBuffer>> = {}
      for (const binaryPath of manifest) {
        guests[binaryPath] = new Uint8Array(
          await (await fetch(`/pid1-boot-bin${binaryPath}`)).arrayBuffer(),
        )
      }
      return e2e.run({
        guests,
        fsWorker: "/fs-worker.js",
        processOwnerWorker: "/process-owner-worker.js",
        preview1Worker: "/preview1-worker.js",
      })
    })
    const engine = page.context().browser()?.browserType().name()
    console.log(JSON.stringify({ engine, report }))
    return { engine }
  },
})
