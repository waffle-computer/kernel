import { expect, test } from "bun:test"
import { RuntimeService, serviceWorkerSource } from "../browser/worker/source.ts"

const source = new URL("../browser/worker/source.ts", import.meta.url).href

/** Runs `body` in a fresh Bun with no DOM `Worker`, as on Node, and returns what it printed. */
function withoutDomWorker(body: string): string {
  const script = `
    globalThis.Worker = undefined;
    const { RuntimeService, createModuleWorker, serviceWorkerSource } = await import(${JSON.stringify(source)});
    const message = (run) => { try { run(); return "started"; } catch (error) { return error.constructor.name + ": " + error.message; } };
    ${body}
  `
  const child = Bun.spawnSync([process.execPath, "--eval", script], { stderr: "pipe" })
  expect(child.stderr.toString()).toBe("")
  return child.stdout.toString()
}

test("a host with a DOM Worker falls back to one shared default per service", () => {
  const display = serviceWorkerSource(RuntimeService.Display, undefined)
  expect(serviceWorkerSource(RuntimeService.Display, undefined)).toBe(display)
  const media = serviceWorkerSource(RuntimeService.Media, undefined)
  expect(serviceWorkerSource(RuntimeService.Media, undefined)).toBe(media)
  expect(media).not.toBe(display)
  const given = () => new Worker("data:text/javascript,")
  expect(serviceWorkerSource(RuntimeService.Display, given)).toBe(given)
})

test("without a DOM Worker, a missing source names the key and the remedy that supplies it", () => {
  const lines = withoutDomWorker(`
    console.log(message(() => serviceWorkerSource(RuntimeService.Display, undefined)));
    console.log(message(() => serviceWorkerSource(RuntimeService.Media, undefined)));
  `).split("\n")
  expect(lines[0]).toBe(
    "TypeError: This host has no DOM Worker to start the display service: the display service is " +
      "browser-only, so pass workers.display as a Worker factory",
  )
  expect(lines[1]).toBe(
    "TypeError: This host has no DOM Worker to start the media service: the media service is " +
      "browser-only, so pass workers.media as a Worker factory",
  )
})

test("without a DOM Worker, a URL source fails with a TypeError and a factory still starts", () => {
  const lines = withoutDomWorker(`
    console.log(message(() => createModuleWorker("/display-worker.js")));
    console.log(message(() => createModuleWorker(() => ({}))));
  `).split("\n")
  expect(lines[0]).toBe(
    "TypeError: This host has no DOM Worker to start /display-worker.js: pass a Worker factory",
  )
  expect(lines[1]).toBe("started")
})
