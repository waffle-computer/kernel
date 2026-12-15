import { buildS2EventFdsGuests } from "./fixtures/s2-event-fds-guests.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

const bins = await buildS2EventFdsGuests()
const wasmRoutes = new Map<string, Uint8Array<ArrayBuffer>>([
  ["/s2-eventfd.wasm", new Uint8Array(bins.eventfd)],
  ["/s2-timerfd.wasm", new Uint8Array(bins.timerfd)],
  ["/s2-signalfd.wasm", new Uint8Array(bins.signalfd)],
  ["/s2-exec-parent.wasm", new Uint8Array(bins.execParent)],
  ["/s2-exec-child.wasm", new Uint8Array(bins.execChild)],
  ["/s2-fork-signalfd.wasm", new Uint8Array(bins.forkSignalfd)],
  ["/s2-scm-rights.wasm", new Uint8Array(bins.scmRights)],
  ["/s2-efault-io.wasm", new Uint8Array(bins.efaultIo)],
])

await runIsolatedPages({
  label: "s2-event-fds-browser",
  port: 0,
  sources: {
    "/tests.js": "s2-event-fds-browser.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route(path, headers) {
    const bytes = wasmRoutes.get(path)
    if (!bytes) return undefined
    return new Response(bytes, {
      headers: { ...headers, "content-type": "application/wasm" },
    })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const report = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./s2-event-fds-browser.js") = await import(path)
      const fetchWasm = async (url: string) => {
        const res = await fetch(url)
        return new Uint8Array(await res.arrayBuffer())
      }
      const [eventfd, timerfd, signalfd, execParent, execChild, forkSignalfd, scmRights, efaultIo] =
        await Promise.all([
          fetchWasm("/s2-eventfd.wasm"),
          fetchWasm("/s2-timerfd.wasm"),
          fetchWasm("/s2-signalfd.wasm"),
          fetchWasm("/s2-exec-parent.wasm"),
          fetchWasm("/s2-exec-child.wasm"),
          fetchWasm("/s2-fork-signalfd.wasm"),
          fetchWasm("/s2-scm-rights.wasm"),
          fetchWasm("/s2-efault-io.wasm"),
        ])
      return fixture.runS2EventFdsBrowser({
        eventfd,
        timerfd,
        signalfd,
        execParent,
        execChild,
        forkSignalfd,
        scmRights,
        efaultIo,
      })
    })
    console.log(JSON.stringify({ engine, ...report }))
    if (
      !report.eventfdOk ||
      !report.timerfdOk ||
      !report.signalfdOk ||
      !report.execZeroImportOk ||
      !report.forkSignalfdOk ||
      !report.scmRightsOk ||
      !report.efaultIoOk
    ) {
      throw new Error(`${engine}: s2 event fds browser suite failed: ${JSON.stringify(report)}`)
    }
    return { engine, ...report }
  },
})
