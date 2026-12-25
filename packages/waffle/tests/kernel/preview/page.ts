/** The page that owns the runtime, and shows a page of a server in it beside its own. */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { startMachine } from "../../../kernel/page/own/machine.ts"
import { ownersOf } from "../../../kernel/preview/owner.ts"
import { routeTo } from "../../../kernel/preview/route.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { PreviewRouter } from "../../../preview/preview.ts"
import type { PreviewHostExchange } from "../../../preview/preview-host.ts"
import type { Runtime } from "../../../runtime.ts"
import type { Kernel } from "../core.ts"
import { serverOf } from "./product.ts"
import { type FromHost, packed, unpacked } from "./wire.ts"

const SHELL = "/usr/bin/dash"
const ENV = { PATH: "/usr/bin:/bin" }
const TEXT = "/work/text"
const LOOKS = 1000
const LOOK_MS = 10
const SAVED = "ours"
/** So long somebody would need at most to say something in a channel of the browser. */
const HEARD_MS = 100
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const decoder = new TextDecoder()

class Product {
  private kernel: Kernel | undefined
  private outside: Outside | undefined
  private link: WebSocket | undefined
  private origin = ""
  private printed = ""
  private readonly abort = new AbortController()
  private readonly router = new PreviewRouter({ originForPort: () => this.origin })
  private readonly runtime: Runtime = createRuntime({}, async (...given) => {
    const machine = await startMachine(...given)
    this.kernel = machine.kernel
    return machine
  })
  private command: ReturnType<Runtime["spawn"]> | undefined

  /** The shell prints its own number, and the server the one that it has. */
  async start(port: number, text: string): Promise<void> {
    await this.write(text)
    this.printed = ""
    const stdout = {
      onChunk: (bytes: Uint8Array): undefined => void (this.printed += decoder.decode(bytes)),
    }
    const script = `echo $$; /usr/bin/server ${port} ${TEXT} & wait`
    this.command = this.runtime.spawn(SHELL, ["-c", script], { env: ENV, stdout })
    await this.until(() => this.printed.split("\n").length > 2, "the server's number")
  }
  async stopServer(): Promise<void> {
    await this.command?.kill()
  }
  write = (text: string): Promise<void> => this.runtime.filesystem.writeFile(TEXT, text)

  /** Shows what listens on this port. The host is connected at `address`, and gives it `origin`. */
  async show(port: number, address: string, origin: string): Promise<void> {
    this.origin = origin
    const kernel = this.kernel!
    this.outside ??= await Outside.start(kernel)
    const listener = addedTo(kernel)
      .sockets.listeners()
      .find((one) => one.port === port)
    if (!listener) throw new Error(`no server listens on ${port}`)
    this.router.register(port, serverOf(routeTo(this.outside, listener)))
    const relay = await this.router.bindHost({ port, signal: this.abort.signal })
    const link = (this.link = new WebSocket(address))
    link.binaryType = "arraybuffer"
    const exchanges = new Map<number, PreviewHostExchange>()
    link.onmessage = ({ data }) => {
      const [number, message] = unpacked<FromHost>(data as string | ArrayBuffer)
      if (message.type !== "open") return exchanges.get(number)?.onmessage?.(message)
      const exchange: PreviewHostExchange = {
        onmessage: null,
        close: () => void exchanges.delete(number),
        postMessage: (output) => link.send(packed(number, output)),
      }
      exchanges.set(number, exchange)
      // The host never sees the authorization.
      const { authorization } = relay
      const { type, ...asked } = message.open
      const open =
        type === "http"
          ? { ...asked, type, authorization, body: null }
          : { ...asked, type, authorization }
      return void relay.dispatch(open, exchange)
    }
    await new Promise((resolve, reject) => {
      link.onopen = resolve
      link.onerror = () => reject(new Error("the host refuses its owner"))
    })
    const frame = document.createElement("iframe")
    // It may not lead this page away, or open others.
    frame.sandbox.add("allow-scripts", "allow-same-origin")
    frame.src = this.router.url(port)
    document.body.append(frame)
  }
  /** What the kernel says of the program behind the port, and what the programs say themselves. */
  owner(port: number): readonly unknown[] {
    const kernel = this.kernel!
    const owners = ownersOf(kernel)
    const found = addedTo(kernel)
      .sockets.listeners()
      .filter((one) => one.port === port)
      .map(({ number }) => owners.get(number))
    const [job, pid] = this.printed.split("\n").map(Number)
    return [found, [{ kind: "process", pid, job }]]
  }
  /** Whether a number that is no server's in here leads anywhere, such as that of a port of the computer. */
  reaches(port: number): boolean {
    const sink = { data() {}, end() {}, error() {} }
    return routeTo(this.outside!, { port, number: 1 }).connect(sink) !== null
  }
  /** Why a preview may not have this origin, or nothing. */
  async refusal(port: number, origin: string): Promise<string | undefined> {
    const router = new PreviewRouter({ originForPort: () => origin })
    router.register(port, { request: () => false, connect: () => null })
    return router.bindHost({ port }).then(() => undefined, String)
  }

  /** Puts something of ours into each store that this origin has, and listens to what others say to it. */
  async keep(): Promise<void> {
    localStorage.setItem(SAVED, SAVED)
    document.cookie = `${SAVED}=${SAVED}`
    const folder = await navigator.storage.getDirectory()
    await folder.getFileHandle(SAVED, { create: true })
    await (await caches.open(SAVED)).put("/kept", new Response(SAVED))
    await new Promise((resolve, reject) => {
      const opening = indexedDB.open(SAVED)
      opening.onsuccess = () => resolve(opening.result.close())
      opening.onerror = () => reject(opening.error!)
    })
    new BroadcastChannel(SAVED).onmessage = ({ data }) => this.told.push(`channel: ${data}`)
    addEventListener("message", ({ data }) => this.told.push(`message: ${data}`))
    void navigator.locks.request(SAVED, () => new Promise(() => {}))
  }
  private readonly told: string[] = []
  async heard(): Promise<readonly string[]> {
    await sleep(HEARD_MS)
    return this.told
  }
  async stop(): Promise<void> {
    this.abort.abort()
    this.link?.close()
    document.querySelector("iframe")?.remove()
    await this.outside?.stop()
    await this.runtime.dispose()
  }
  private async until(isSo: () => boolean, what: string): Promise<void> {
    for (let look = 0; !isSo(); look++) {
      if (look === LOOKS) throw new Error(`never: ${what}`)
      await sleep(LOOK_MS)
    }
  }
}
const product = new Product()
export type ProductPage = typeof product
Object.assign(globalThis, { product })
