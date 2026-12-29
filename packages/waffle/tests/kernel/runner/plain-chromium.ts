/**
 * A Chromium that shows, hides and stops its tabs as it does for a person. Playwright tells the browser that somebody looks at each of its
 * pages, and such a page is never stopped. A second connection can go without that. The first one has only started the browser then, and
 * leaves the tabs alone that the second one opens in the browser's own profile. This one also keeps a page that was left for going back,
 * which Playwright turns off.
 */
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  type Browser,
  type BrowserContext,
  chromium,
  type ConnectOverCDPTransport,
} from "playwright"
import { untilObserved } from "../../../testing/page-wait.ts"
import type { TestRun } from "./test-run.ts"

/** Playwright makes the profile in the folder that this part of the suite has for itself. */
const PROFILE = "playwright_chromiumdev_profile-"
/** The browser writes its port and the path of its socket there. */
const ADDRESS = "DevToolsActivePort"

export interface PlainChromium {
  readonly context: BrowserContext
  readonly profile: string
}
/**
 * Playwright 1.66 enables focus emulation even with noDefaults. A second session cannot
 * undo it. Turn it off on the connection that requested it so Chromium can freeze tabs.
 */
async function withRealFocus(url: string): Promise<Browser> {
  const socket = new WebSocket(url)
  const transport: ConnectOverCDPTransport = {
    send(message) {
      const emulate = "method" in message && message.method === "Emulation.setFocusEmulationEnabled"
      const command = emulate ? { ...message, params: { enabled: false } } : message
      socket.send(JSON.stringify(command))
    },
    close: () => socket.close(),
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error("Could not connect to Chromium"))
    })
    socket.onmessage = ({ data }: MessageEvent<string>) => transport.onmessage?.(JSON.parse(data))
    socket.onclose = ({ reason }) => transport.onclose?.(reason)
    return await chromium.connectOverCDP(transport, { noDefaults: true })
  } catch (error) {
    socket.close()
    throw error
  }
}

/** One for each part of a suite. */
export async function openPlainChromium({ lifecycle, closers }: TestRun): Promise<PlainChromium> {
  const { scratch } = lifecycle
  await lifecycle.launch("chromium", undefined, {
    channel: "chromium",
    args: ["--remote-debugging-port=0"],
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  })
  const names = (await readdir(scratch)).filter((name) => name.startsWith(PROFILE))
  if (names.length !== 1) throw new Error(`${names.length} profiles in ${scratch}, not one`)
  const profile = join(scratch, names[0]!)
  let address: readonly string[] = []
  await untilObserved(async () => {
    address = (await readFile(join(profile, ADDRESS), "utf8").catch(() => "")).split("\n")
    return address.length === 2
  }, "the browser's port")
  const [port, path] = address
  const browser = await withRealFocus(`ws://127.0.0.1:${port}${path}`)
  closers.push(() => browser.close())
  const [context] = browser.contexts()
  if (!context) throw new Error("the browser has no profile of its own")
  return { context, profile }
}
