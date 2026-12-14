import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build, createServer, preview, type ViteDevServer, type PreviewServer } from "vite"
import { createRuntime, type Runtime } from "../index.js"
import { PreviewRouter } from "../browser/preview.js"
import type { PreviewHostRelay } from "../browser/preview-host.js"
import { previewNetworkFixture } from "./preview-network-fixture.js"
import { startPreviewReferenceHost } from "./preview-host-reference.js"

const decoder = new TextDecoder()

async function deadline<T>(work: Promise<T>, label: string): Promise<T> {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(() => expired.reject(Error(`Timed out: ${label}`)), 5000)
  try {
    return await Promise.race([work, expired.promise])
  } finally {
    clearTimeout(timer)
  }
}

function nativePort(server: ViteDevServer["httpServer"]): number {
  const address = server?.address()
  if (!address || typeof address === "string") throw Error("No native Vite listener")
  return address.port
}

async function checkRoute(hostURL: string, path: string, content: string): Promise<string> {
  const response = await fetch(new URL(path, hostURL), { signal: AbortSignal.timeout(5000) })
  expect(response.status).toBe(200)
  const body = await response.text()
  expect(body).toContain(content)
  return body
}

async function checkUpgrade(relay: PreviewHostRelay, token: string): Promise<void> {
  const received = Promise.withResolvers<string>()
  let output = ""
  const connection = relay.connect(
    relay.authorization,
    {
      url: `${relay.origin}/?token=${token}`,
      method: "GET",
      headers: [
        ["Origin", relay.origin],
        ["Connection", "Upgrade"],
        ["Upgrade", "websocket"],
        ["Sec-WebSocket-Version", "13"],
        ["Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="],
        ["Sec-WebSocket-Protocol", "vite-hmr"],
      ],
    },
    {
      data(bytes) {
        output += decoder.decode(bytes)
        if (output.includes('"type":"connected"')) received.resolve(output)
      },
      end() {
        received.reject(Error(`Upgrade ended before Vite connected: ${output}`))
      },
      error(message) {
        received.reject(Error(message))
      },
    },
  )
  try {
    expect(connection).not.toBeNull()
    const response = await deadline(received.promise, "root upgrade")
    expect(response).toStartWith("HTTP/1.1 101 Switching Protocols\r\n")
    expect(response).toContain("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
    expect(response).toContain("Sec-WebSocket-Protocol: vite-hmr")
  } finally {
    connection?.close()
  }
}

type Cleanup = () => void | Promise<void>

async function cleanup(operations: readonly Cleanup[]): Promise<void> {
  const errors: unknown[] = []
  for (const operation of operations) {
    try {
      await operation()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, "Vite fixture cleanup failed")
}

async function closePreview(server: PreviewServer | undefined) {
  if (!server) return
  if ("closeAllConnections" in server.httpServer) server.httpServer.closeAllConnections()
  await new Promise<void>((resolve, reject) =>
    server.httpServer.close((error) => (error ? reject(error) : resolve())),
  )
}

test("stock Vite 8 dev and preview use virtual listeners through separate-origin root routes", async () => {
  const root = await mkdtemp(join(process.env.NETWORK_SCRATCH_ROOT ?? tmpdir(), "waffle-vite-"))
  let runtime: Runtime | undefined
  const origins = new Map<number, string>()
  const roots = new PreviewRouter({
    originForPort: (port) => origins.get(port) ?? "",
  })
  const bridges: ReturnType<typeof previewNetworkFixture>[] = []
  const hosts: Awaited<ReturnType<typeof startPreviewReferenceHost>>[] = []
  let dev: ViteDevServer | undefined
  let production: PreviewServer | undefined
  try {
    runtime = createRuntime({
      workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
      filesystem: {
        storage: "memory",
      },
      processHost() {
        throw Error("Preview activated processes")
      },
    })
    await writeFile(join(root, "package.json"), '{"type":"module"}')
    await writeFile(
      join(root, "index.html"),
      '<div id="app">Vite transport</div><script type="module" src="/main.ts"></script>',
    )
    await writeFile(
      join(root, "main.ts"),
      'import "./style.css"; document.querySelector("#app")!.textContent = "stock-vite";',
    )
    await writeFile(join(root, "style.css"), "body { color: rgb(12, 34, 56); }")
    dev = await createServer({ root, logLevel: "silent", server: { host: "127.0.0.1", port: 0 } })
    await dev.listen()
    const network = await runtime.network()
    const development = previewNetworkFixture(network, [roots], nativePort(dev.httpServer), 5173)
    bridges.push(development)
    development.listen()
    expect(development.events).toEqual(["listening 5173"])
    const host = await startPreviewReferenceHost({
      router: roots,
      port: 5173,
      allocated: (origin) => origins.set(5173, origin),
    })
    hosts.push(host)
    await checkRoute(host.url.href, "/?value=a%2Bb", "Vite transport")
    await checkRoute(host.url.href, "/@vite/client", "WebSocket")
    await checkRoute(host.url.href, "/main.ts", "stock-vite")
    const relay = await roots.bindHost({ port: 5173 })
    await checkUpgrade(relay, dev.config.webSocketToken)
    development.stopListening()
    expect(development.events).toEqual(["listening 5173", "stopped 5173"])
    expect(roots.serves(5173)).toBe(false)
    expect(relay.closed).toBe(true)
    expect(() => roots.url(5173)).toThrow("No authenticated preview host")
    await expect(relay.fetch(relay.authorization, new Request(host.url))).rejects.toThrow("closed")
    expect((await fetch(host.url, { signal: AbortSignal.timeout(5000) })).status).toBe(502)
    await dev.close()
    dev = undefined
    await build({ root, logLevel: "silent" })
    production = await preview({
      root,
      logLevel: "silent",
      preview: { host: "127.0.0.1", port: 0 },
    })
    const built = previewNetworkFixture(network, [roots], nativePort(production.httpServer), 4173)
    bridges.push(built)
    built.listen()
    const previewHost = await startPreviewReferenceHost({
      router: roots,
      port: 4173,
      allocated: (origin) => origins.set(4173, origin),
    })
    hosts.push(previewHost)
    const html = await checkRoute(previewHost.url.href, "/", "Vite transport")
    const assets = Array.from(
      html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g),
      (match) => match[1]!,
    )
    expect(assets).toHaveLength(2)
    for (const asset of assets)
      await checkRoute(previewHost.url.href, asset, asset.endsWith(".css") ? "body" : "stock-vite")
    await built.close()
    expect(built.events).toEqual(["listening 4173", "stopped 4173"])
    expect(roots.serves(4173)).toBe(false)
    expect(() => roots.url(4173)).toThrow("No authenticated preview host")
    expect((await fetch(previewHost.url, { signal: AbortSignal.timeout(5000) })).status).toBe(502)
    for (const bridge of bridges) {
      await bridge.close()
      expect(bridge.connections).toBe(0)
      expect(bridge.errors).toEqual([])
    }
  } finally {
    const closing: Cleanup[] = hosts.map((host) => () => host.close())
    await cleanup(
      closing.concat(
        bridges.map((bridge) => () => bridge.close()),
        [
          () => closePreview(production),
          () => dev?.close(),
          () => runtime?.dispose(),
          () => rm(root, { recursive: true, force: true }),
        ],
      ),
    )
  }
}, 30_000)
