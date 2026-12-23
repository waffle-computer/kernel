/**
 * Safari through WebDriver, with as much of Playwright's pages as the tests use. All pages of a part are tabs of one
 * session, whose storage goes with it. The browser may be on another computer, which then sees the pages through a tunnel.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { BrowserContext } from "playwright"

const SESSION_FILE = "safari-session"
const PAGE_MS = 60_000
const SHOWN = 300
const TELL_MS = 1000
const MACS_OWN = '{"browserName":"safari"}'

/** Where Safari is, from the environment. */
export interface SafariPlace {
  /** The address of a driver that runs already. */
  readonly driver: string
  /** The port that pages come from, when the browser only sees that one. */
  readonly port: number
  /** What WebDriver has to give us: the Mac's own browser when nothing is said, or that of one iPhone simulator. */
  readonly capabilities: object
}
export function safariPlace(env: NodeJS.ProcessEnv = process.env): SafariPlace {
  const driver = env.WAFFLE_TEST_WEBDRIVER
  if (!driver) throw new Error("WAFFLE_TEST_WEBDRIVER must name the address of a safaridriver")
  const port = Number(env.WAFFLE_TEST_PAGE_PORT ?? 0)
  const capabilities = JSON.parse(env.WAFFLE_TEST_CAPABILITIES ?? MACS_OWN) as object
  return { driver, port, capabilities }
}

interface Failure {
  readonly error: string
  readonly message: string
}
async function ask<T>(method: string, url: string, body?: object): Promise<T> {
  const response = await fetch(url, {
    method,
    // Safari's driver ends a quiet connection after some seconds.
    keepalive: false,
    signal: AbortSignal.timeout(2 * PAGE_MS),
    ...(body && {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  })
  const { value } = (await response.json()) as { value: T | Failure }
  if (response.ok) return value as T
  const { error, message } = value as Failure
  throw new Error(`${method} ${new URL(url).pathname}: ${error}, ${message}`)
}

/** What a page sends to `ANSWER` on its own server, so that a test may ask again while an answer is not there yet. */
export interface PageAnswer {
  readonly id: number
  readonly text?: string
  readonly error?: string
}
export const ANSWER = "/answer-to-the-test"
const SEND = `const [id, source, isCall, argument] = arguments
const send = (answer) => fetch("${ANSWER}", { method: "POST", body: JSON.stringify({ id, ...answer }) })
;(async () => { const work = (0, eval)("(" + source + ")"); return isCall ? await work(argument) : await work })()
  .then((value) => send({ text: JSON.stringify(value) }), (error) => send({ error: error && error.stack ? error + "\\n" + error.stack : String(error) }))`
const LISTEN = `(globalThis.testErrors = [], addEventListener("error", (event) => testErrors.push(event.message)), addEventListener("unhandledrejection", (event) => testErrors.push(String(event.reason))), 0)`

interface Asker {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}
type Listener = (error: Error) => void

class SafariTab {
  private onError: Listener = () => {}
  constructor(
    private readonly session: SafariSession,
    private readonly handle: string,
  ) {}
  on(name: string, listener: Listener): void {
    if (name === "pageerror") this.onError = listener
  }
  async goto(url: string): Promise<void> {
    await this.session.at(this.handle, () => this.session.ask("POST", "/url", { url }))
    // Errors before this are missed: the protocol has no way to be there first.
    await this.evaluate(LISTEN)
  }
  async evaluate(work: string | ((argument: never) => unknown), argument?: unknown) {
    const { id, answer } = this.session.expect()
    const args = [id, String(work), typeof work !== "string", argument ?? null]
    await this.session.at(this.handle, () =>
      this.session.ask("POST", "/execute/sync", { script: SEND, args }),
    )
    return answer
  }
  async waitForFunction(source: string, _argument: unknown, { timeout }: { timeout: number }) {
    const isThere = `(async () => {
      const until = performance.now() + ${timeout}
      while (!(${source})) {
        if (performance.now() > until) throw new Error("the page did not get ready")
        await new Promise((later) => setTimeout(later, 5))
      }
    })()`
    await this.evaluate(isThere)
  }
  /** Only Playwright can ask for it. */
  async requestGC(): Promise<void> {}
  async tellErrors(): Promise<void> {
    const errors = (await this.evaluate("globalThis.testErrors")) as string[] | undefined
    for (const error of errors ?? []) this.onError(new Error(error.slice(0, SHOWN)))
  }
}

/** A session that a killed part left would stay open, and keep the next one out. */
export async function endLeftSession(folder: string): Promise<void> {
  const file = join(folder, SESSION_FILE)
  if (!existsSync(file)) return
  await ask("DELETE", readFileSync(file, "utf8")).catch(() => undefined)
  await Bun.file(file).delete()
}

export class SafariSession {
  private readonly tabs: SafariTab[] = []
  private readonly waiting = new Map<number, Asker>()
  private last = 0
  private front = ""
  /** The driver answers for the tab that it last switched to, so two askers must not switch at the same time. */
  private turn: Promise<unknown> = Promise.resolve()
  private constructor(
    private readonly address: string,
    private readonly version: string,
    private readonly file: string,
  ) {}

  static async open(
    { driver, capabilities: alwaysMatch }: SafariPlace,
    folder: string,
  ): Promise<SafariSession> {
    await endLeftSession(folder)
    const file = join(folder, SESSION_FILE)
    const { sessionId, capabilities } = await ask<{
      sessionId: string
      capabilities: Readonly<Record<string, unknown>>
    }>("POST", `${driver}/session`, { capabilities: { alwaysMatch } })
    const address = `${driver}/session/${sessionId}`
    writeFileSync(file, address)
    await ask("POST", `${address}/timeouts`, { script: PAGE_MS, pageLoad: PAGE_MS })
    return new SafariSession(address, String(capabilities.browserVersion), file)
  }
  ask = <T>(method: string, path: string, body?: object): Promise<T> =>
    ask(method, this.address + path, body)
  at<T>(handle: string, work: () => Promise<T>): Promise<T> {
    const both = async (): Promise<T> => {
      if (this.front !== handle) await this.ask("POST", "/window", { handle })
      this.front = handle
      return work()
    }
    const mine = this.turn.then(both, both)
    this.turn = mine.catch(() => undefined)
    return mine
  }
  expect(): { readonly id: number; readonly answer: Promise<unknown> } {
    const id = ++this.last
    const answer = new Promise<unknown>((resolve, reject) =>
      this.waiting.set(id, { resolve, reject }),
    )
    answer.catch(() => undefined)
    return { id, answer }
  }
  /** What the page's server got from the page. */
  answered({ id, text, error }: PageAnswer): void {
    const asker = this.waiting.get(id)
    this.waiting.delete(id)
    if (error !== undefined) asker?.reject(new Error(error))
    else asker?.resolve(text === undefined ? undefined : JSON.parse(text))
  }
  on(): void {}
  browser = () => ({ version: () => this.version })
  /** The first is the tab in front that a session begins with. A browser gives less time to those behind it. */
  async newPage(): Promise<SafariTab> {
    const handle =
      this.tabs.length === 0 ? await this.ask<string>("GET", "/window") : await this.newTab()
    const tab = new SafariTab(this, handle)
    this.tabs.push(tab)
    return tab
  }
  private async newTab(): Promise<string> {
    const { handle } = await this.ask<{ handle: string }>("POST", "/window/new", { type: "tab" })
    return handle
  }
  /** Closes its windows too, and forgets what the pages have stored. */
  async close(): Promise<void> {
    const told = this.tabs.map((tab) => tab.tellErrors().catch(() => undefined))
    await Promise.race([Promise.all(told), Bun.sleep(TELL_MS)])
    await this.ask("DELETE", "")
    await Bun.file(this.file).delete()
  }
  /** The tests use no more of a context than this class has. */
  asContext = (): BrowserContext => this as unknown as BrowserContext
}
