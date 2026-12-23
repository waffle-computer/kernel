import { existsSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { mkdtemp, rm } from "node:fs/promises"
import { type BrowserContext, type BrowserType, chromium, firefox, type Page, webkit } from "playwright"
import { settingsOf } from "../../../browsers.ts"
import { type BoardSession, EMPTY_NETWORK, type NetworkCount, type PlaywrightEngine, type RemoteCall } from "./browser.ts"

const TYPES: Readonly<Record<PlaywrightEngine, BrowserType>> = { chromium, firefox, webkit }
const ARGS: Readonly<Record<PlaywrightEngine, string[]>> = {
  chromium: ["--enable-gpu", "--ignore-gpu-blocklist"],
  firefox: [],
  webkit: [],
}

/** Where each engine keeps OPFS inside its profile. */
const OPFS_PATH: Readonly<Record<PlaywrightEngine, RegExp>> = {
  chromium: /\/File System\//,
  firefox: /\/fs\//,
  webkit: /\/(FileSystem|fs)\//i,
}

/** One browser process with its own on-disk profile. Closing it removes both. */
export class Session implements BoardSession {
  readonly context: BrowserContext
  readonly page: Page
  readonly log: string[] = []
  readonly #profile: string
  readonly #engine: PlaywrightEngine
  readonly #pending = new Set<Promise<void>>()
  #net: NetworkCount = { ...EMPTY_NETWORK }
  #crash!: (error: Error) => void
  readonly crashed: Promise<never>

  private constructor(context: BrowserContext, page: Page, profile: string, engine: PlaywrightEngine) {
    this.context = context
    this.page = page
    this.#profile = profile
    this.#engine = engine
    this.crashed = new Promise<never>((_, reject) => (this.#crash = reject))
    this.crashed.catch(() => {})
    this.#listen()
  }

  static async open(engine: PlaywrightEngine): Promise<Session> {
    const profile = await mkdtemp("/work/tmp/sb-")
    try {
      const context = await TYPES[engine].launchPersistentContext(profile, {
        headless: true,
        args: ARGS[engine],
        ...settingsOf(engine),
        viewport: { width: 1280, height: 800 },
        timeout: 120_000,
      })
      const page = context.pages()[0] ?? (await context.newPage())
      return new Session(context, page, profile, engine)
    } catch (error) {
      await rm(profile, { recursive: true, force: true })
      throw error
    }
  }

  #note(line: string): void {
    if (this.log.length < 60) this.log.push(line.slice(0, 600))
  }

  #listen(): void {
    this.page.on("crash", () => this.#crash(new Error("page crashed")))
    this.page.on("pageerror", (error) => this.#note(`pageerror: ${error.message}`))
    this.page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") this.#note(`${message.type()}: ${message.text()}`)
    })
    this.page.on("websocket", (socket) => {
      socket.on("framereceived", ({ payload }) => (this.#net.webSocketBytes += payload.length))
    })
    this.context.on("requestfailed", (request) => this.#note(`requestfailed: ${request.url().slice(0, 160)} ${request.failure()?.errorText}`))
    this.context.on("requestfinished", (request) => {
      if (request.url().startsWith("http://127.0.0.1:") || !request.url().startsWith("http")) return
      const count = this.#net
      const done = request.sizes().then(
        (sizes) => {
          count.requests++
          count.bodyBytes += sizes.responseBodySize
          count.wireBytes += sizes.responseBodySize + sizes.responseHeadersSize
        },
        () => void count.unsized++,
      )
      this.#pending.add(done)
      void done.finally(() => this.#pending.delete(done))
    })
  }

  get version(): string {
    return this.context.browser()?.version() ?? "unknown"
  }

  async goto(url: string): Promise<void> {
    await this.page.goto(url, { waitUntil: "commit", timeout: 60_000 })
  }

  installRemote(script: string): Promise<void> {
    return this.page.addInitScript({ content: script }).then(() => {})
  }

  remote<T>(call: RemoteCall, args: readonly unknown[]): Promise<T> {
    return this.page.evaluate(
      ({ name, list }) => (globalThis as unknown as { __sb: Record<string, (...a: readonly unknown[]) => Promise<never>> }).__sb[name]!(...list),
      { name: call, list: args },
    ) as Promise<T>
  }

  /** Bytes the engine has written for OPFS into this profile. Zero means its storage was only memory. */
  opfsOnDisk(): number {
    let bytes = 0
    for (const rel of readdirSync(this.#profile, { recursive: true, encoding: "utf8" })) {
      if (!OPFS_PATH[this.#engine].test(`/${rel}`)) continue
      const stat = statSync(join(this.#profile, rel), { throwIfNoEntry: false })
      if (stat?.isFile()) bytes += stat.size
    }
    return bytes
  }

  screenshot(): Promise<Uint8Array> {
    return this.page.screenshot({ timeout: 5000 })
  }

  resetNetwork(): void {
    this.#net = { ...EMPTY_NETWORK }
  }

  async network(): Promise<NetworkCount> {
    await Promise.race([Promise.all(this.#pending), Bun.sleep(3000)])
    return { ...this.#net }
  }

  async close(): Promise<void> {
    try {
      await Promise.race([this.context.close(), Bun.sleep(20_000)])
    } finally {
      await rm(this.#profile, { recursive: true, force: true, maxRetries: 3 })
      if (existsSync(this.#profile)) console.error(`left behind: ${this.#profile}`)
    }
  }
}
