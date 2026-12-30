/** Vite as it is, behind the way to a server in here: its page, its WebSocket, and a change that shows up. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build, createServer, preview } from "vite"
import { listeningIn } from "../../../kernel/sockets/listening.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { ownersOf } from "../../../kernel/preview/owner.ts"
import { routeTo } from "../../../kernel/preview/route.ts"
import { PreviewRouter } from "../../../preview/preview.ts"
import type { PreviewHostRelay } from "../../../preview/preview-host.ts"
import { startPreviewReferenceHost } from "../../preview-host-reference.ts"
import { listenFor } from "./native.ts"
import { Place, textOf, until } from "./place.ts"
import { serverOf } from "./product.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const LIMIT_MS = 60_000
const LOOPBACK = "127.0.0.1"
const DEV = 5173
const BUILT = 4173
const BAD_GATEWAY = 502
const FILES = {
  "package.json": '{"type":"module"}',
  "index.html": '<div id="app">Vite</div><script type="module" src="/main.ts"></script>',
  "main.ts":
    'import "./style.css"; document.querySelector("#app")!.textContent = "before"; import.meta.hot?.accept()',
  "style.css": "body { color: rgb(12, 34, 56); }",
}
const closers: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close()
})

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "waffle-vite-"))
  closers.push(() => rm(root, { recursive: true, force: true }))
  await Promise.all(Object.entries(FILES).map(([name, text]) => writeFile(join(root, name), text)))
  return root
}
const portOf = (server: { address(): AddressInfo | string | null } | null): number =>
  (server!.address() as AddressInfo).port

/** The server of the computer, seen from a page of its own origin. */
async function shown(port: number, native: number) {
  const place = await Place.open()
  closers.push(() => place.outside.stop())
  const inside = await Outside.start(place.page, { core: place.core })
  closers.push(() => inside.stop())
  const endListener = await listenFor(inside, port, native)
  const listener = listeningIn(place.outside.sockets)[0]!
  expect(ownersOf(place.page).get(listener.number)).toEqual({ kind: "manual" })

  let origin = ""
  const router = new PreviewRouter({ originForPort: () => origin })
  const server = serverOf(routeTo(place.outside, listener))
  router.register(port, server)
  const allocated = (given: string): void => void (origin = given)
  const host = await startPreviewReferenceHost({ router, port, allocated })
  closers.push(() => host.close())
  const get = async (path: string): Promise<string> => {
    const response = await fetch(new URL(path, host.url))
    expect([path, response.status]).toEqual([path, 200])
    return response.text()
  }
  return { router, host, get, server, endListener }
}
function listenToVite(relay: PreviewHostRelay, token: string) {
  let heard = ""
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
      data: (bytes) => void (heard += textOf(bytes)),
      end: () => void (heard += "[end]"),
      error: (message) => void (heard += `[${message}]`),
    },
  )!
  closers.push(() => connection.close())
  return () => heard
}

test(
  "Vite shows its page, and tells it of a change",
  async () => {
    const root = await project()
    const dev = await createServer({
      root,
      logLevel: "silent",
      server: { host: LOOPBACK, port: 0 },
    })
    closers.push(() => dev.close())
    await dev.listen()
    const { router, host, get, server, endListener } = await shown(DEV, portOf(dev.httpServer))
    expect(await get("/?value=a%2Bb")).toContain('<div id="app">Vite</div>')
    expect(await get("/@vite/client")).toContain("WebSocket")
    expect(await get("/main.ts")).toContain('"before"')

    const relay = await router.bindHost({ port: DEV })
    const heard = listenToVite(relay, dev.config.webSocketToken)
    await until(() => heard().includes('"type":"connected"'))
    expect(heard()).toStartWith("HTTP/1.1 101 Switching Protocols\r\n")
    expect(heard()).toContain("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
    await writeFile(join(root, "main.ts"), FILES["main.ts"].replace("before", "after"))
    await until(() => /"type":"update".*"path":"\/main.ts"/.test(heard()))
    const again = await relay.fetch(relay.authorization, new Request(`${relay.origin}/main.ts?t=1`))
    expect(await again.text()).toContain('"after"')

    await endListener()
    await expect(relay.fetch(relay.authorization, new Request(host.url))).rejects.toThrow(
      `No preview server on port ${DEV}`,
    )
    router.unregister(DEV, server)
    expect(relay.closed).toBe(true)
    expect(() => router.url(DEV)).toThrow("No authenticated preview host")
    expect((await fetch(host.url)).status).toBe(BAD_GATEWAY)
  },
  LIMIT_MS,
)

test(
  "what Vite has built is shown too",
  async () => {
    const root = await project()
    await build({ root, logLevel: "silent" })
    const built = await preview({
      root,
      logLevel: "silent",
      preview: { host: LOOPBACK, port: 0 },
    })
    closers.push(() => built.close())
    const { get } = await shown(BUILT, portOf(built.httpServer as never))
    const page = await get("/")
    const assets = Array.from(page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), ([, at]) => at!)
    expect(assets).toHaveLength(2)
    const texts = await Promise.all(assets.map(get))
    expect(texts.join("\n")).toContain("before")
    expect(texts.join("\n")).toContain("#0c2238")
  },
  LIMIT_MS,
)
