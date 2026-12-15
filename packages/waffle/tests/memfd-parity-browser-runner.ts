import { buildHostMemfdReceiverWasm, buildMemfdParityWasm } from "./fixtures/memfd-parity-guest.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

const parityWasm = await buildMemfdParityWasm()
const receiverWasm = await buildHostMemfdReceiverWasm()

await runIsolatedPages({
  label: "memfd-parity-browser",
  port: 0,
  sources: {
    "/tests.js": "memfd-parity-browser.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route(path, headers) {
    if (path === "/memfd-parity.wasm") {
      return new Response(parityWasm, {
        headers: { ...headers, "content-type": "application/wasm" },
      })
    }
    if (path === "/host-memfd-receiver.wasm") {
      return new Response(receiverWasm, {
        headers: { ...headers, "content-type": "application/wasm" },
      })
    }
    return undefined
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const report = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./memfd-parity-browser.js") = await import(path)
      const [parityBuf, receiverBuf] = await Promise.all([
        fetch("/memfd-parity.wasm").then((r) => r.arrayBuffer()),
        fetch("/host-memfd-receiver.wasm").then((r) => r.arrayBuffer()),
      ])
      return fixture.runMemfdParityBrowser(new Uint8Array(parityBuf), new Uint8Array(receiverBuf))
    })
    console.log(JSON.stringify({ engine, ...report }))
    if (report.parityExitCode !== 0) {
      throw new Error(`${engine}: memfd parity guest failed: ${JSON.stringify(report)}`)
    }
    if (
      report.hostReadlink !== "/memfd:xkb-keymap (deleted)" ||
      report.hostBody !== "browser-keymap-data"
    ) {
      throw new Error(`${engine}: named host memfd mismatch: ${JSON.stringify(report)}`)
    }
    if (
      report.defaultReadlink !== "/memfd:host (deleted)" ||
      report.defaultBody !== "browser-default-data"
    ) {
      throw new Error(`${engine}: default host memfd mismatch: ${JSON.stringify(report)}`)
    }
    return { engine, ...report }
  },
})
