/** Injected into a public demo page. Drives the page's own terminal the way a keyboard would. */
import { type CaseId, CaseId as Cases, GEN_AWK, GUEST_SCRIPT, PYTHON_SCRIPT } from "../lib/cases.ts"
import { type GuestAdapter, runCases, runOne } from "./suite.ts"

export interface RemoteTerminal {
  readonly screen: string
  readonly prompt: string
  readonly dir: string
}

interface JsLinuxTerm {
  handler?: (text: string) => void
}

/** Public demos fail silently on screen, so keep what the page and its Workers throw. */
const pageErrors: string[] = []
const keep = (text: string): void => {
  if (pageErrors.length < 20) pageErrors.push(text.slice(0, 300))
}
addEventListener("error", (event) => keep(`error: ${event.message} ${event.filename}:${event.lineno}`))
addEventListener("unhandledrejection", (event) => keep(`unhandledrejection: ${String(event.reason)}`))
const printError = console.error.bind(console)
console.error = (...args: unknown[]): void => {
  keep(`console.error: ${args.map(String).join(" ")}`)
  printError(...args)
}
const PageWorker = globalThis.Worker
globalThis.Worker = class extends PageWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options)
    this.addEventListener("error", (event) => keep(`worker ${String(url)}: ${event.message} ${event.filename}:${event.lineno}`))
  }
}

const epoch = (): number => performance.timeOrigin + performance.now()

/** Waffle OS draws on a canvas, and its own module exposes the visible text. */
const WAFFLE_OS = "waffle-os"
let visibleLines: (() => readonly string[]) | undefined
let looking = false
function readWaffleOs(): string {
  if (visibleLines) return visibleLines().map((line) => line.trimEnd()).join("\n")
  const url = performance.getEntriesByType("resource").find((entry) => /\/assets\/desktop-.*\.js$/.test(entry.name))?.name
  // The desktop's file needs the page's first script. Importing it before the page has hidden its boot screen would run that script
  // too early, perhaps before the page has a body, and the page would stay at its boot screen.
  if (!url || looking || !document.querySelector<HTMLElement>("#bootloader")?.hidden) return ""
  looking = true
  void import(url).then((mod: { visibleLines?: () => readonly string[] }) => {
    visibleLines = mod.visibleLines
    looking = false
  })
  return ""
}

function readScreen(selector: string): string {
  if (selector === WAFFLE_OS) return readWaffleOs()
  const root = document.querySelector(selector)
  if (!root) return ""
  const rows = root.children.length > 1 ? Array.from(root.children) : Array.from(root.firstElementChild?.children ?? [root])
  return rows.map((row) => (row.textContent ?? "").replaceAll("\u00a0", " ")).join("\n")
}

function watch(selector: string, onText: (text: string) => void): () => void {
  let stopped = false
  const check = (): void => {
    if (!stopped) onText(readScreen(selector))
  }
  const observer = new MutationObserver(check)
  // At a page's very first moment WebKit has a document without an element in it.
  observer.observe(document, { subtree: true, childList: true, characterData: true })
  // The observer is what times a case. The poll covers a terminal that draws on a canvas.
  const timer = setInterval(check, selector === WAFFLE_OS ? 8 : 250)
  check()
  return () => {
    stopped = true
    observer.disconnect()
    clearInterval(timer)
  }
}

function waitText(selector: string, match: (text: string) => boolean, timeoutMs: number, what: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let stop = (): void => {}
    const timer = setTimeout(() => {
      stop()
      reject(new Error(`no ${what} in ${timeoutMs} ms; page text: ${(readScreen(selector) || document.body.innerText).trim().slice(-600)}; page errors: ${pageErrors.join(" | ") || "none seen"}; isolated: ${globalThis.crossOriginIsolated}; service worker: ${navigator.serviceWorker?.controller?.scriptURL ?? "none"}`))
    }, timeoutMs)
    let done = false
    stop = watch(selector, (text) => {
      if (done || !match(text)) return
      done = true
      clearTimeout(timer)
      const at = epoch()
      queueMicrotask(() => stop())
      resolve(at)
    })
  })
}

function typeInto(text: string): void {
  const jslinux = (globalThis as unknown as { term?: JsLinuxTerm }).term
  if (typeof jslinux?.handler === "function") {
    jslinux.handler(text.replaceAll("\n", "\r"))
    return
  }
  const area = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea") ?? document.querySelector("textarea")
  if (!area) throw new Error("no terminal input element")
  area.focus()
  // Shells turn on bracketed paste, where a pasted newline does not run the line. Press Enter instead.
  const parts = text.split("\n")
  for (const [i, part] of parts.entries()) {
    if (part) pasteInto(area, part)
    if (i < parts.length - 1) pressEnter(area)
  }
}

function pressEnter(area: HTMLTextAreaElement): void {
  for (const type of ["keydown", "keyup"]) {
    const event = new KeyboardEvent(type, { key: "Enter", code: "Enter", bubbles: true, cancelable: true })
    Object.defineProperty(event, "keyCode", { value: 13 })
    Object.defineProperty(event, "which", { value: 13 })
    area.dispatchEvent(event)
  }
}

function pasteInto(area: HTMLTextAreaElement, text: string): void {
  const paste = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => text } })
  area.dispatchEvent(paste)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function putText(term: RemoteTerminal, rel: string, text: string): Promise<void> {
  typeInto(`cat >${term.dir}/${rel} <<'SB_EOF'\n`)
  for (const line of text.trimEnd().split("\n")) {
    typeInto(`${line}\n`)
    await sleep(15)
  }
  typeInto(`SB_EOF\n`)
  await sleep(200)
  typeInto(`clear; echo PUT_${rel.length}''_OK\n`)
  await waitText(term.screen, (t) => t.includes(`PUT_${rel.length}_OK`), 120_000, `upload of ${rel}`)
}

const api = {
  async waitPrompt(term: RemoteTerminal, timeoutMs: number): Promise<{ promptEpochMs: number; echoEpochMs: number }> {
    const prompt = new RegExp(term.prompt)
    const promptEpochMs = await waitText(term.screen, (t) => prompt.test(t.trimEnd()), timeoutMs, "prompt")
    typeInto("echo SB''_READY\n")
    const echoEpochMs = await waitText(term.screen, (t) => t.includes("SB_READY"), 60_000, "echo")
    return { promptEpochMs, echoEpochMs }
  },
  async suite(term: RemoteTerminal, ids: readonly CaseId[], samples: number): Promise<Record<string, unknown>> {
    const meta: Record<string, unknown> = { timerResolution: "one terminal paint, about 16 ms" }
    const guest: GuestAdapter = {
      meta,
      boot: async () => {},
      async prepare() {
        typeInto(`mkdir -p ${term.dir}\n`)
        await putText(term, "b.sh", GUEST_SCRIPT)
        await putText(term, "gen.awk", GEN_AWK)
        await putText(term, "bench.py", PYTHON_SCRIPT)
        await runOne(guest, Cases.GEN)
        meta.check = (await runOne(guest, Cases.CHECK)).result
        meta.env = (await runOne(guest, Cases.ENV)).result
      },
      async start(caseId, id, onText) {
        typeInto("clear\n")
        await sleep(60)
        const stop = watch(term.screen, (text) => {
          onText(text)
          if (new RegExp(`@[RN]${id}:`).test(text)) queueMicrotask(() => stop())
        })
        typeInto(`sh ${term.dir}/b.sh ${caseId} ${id}\n`)
      },
    }
    await guest.prepare()
    const cases = await runCases(guest, ids, samples, (note) => console.log(`[sb] ${note}`))
    return { meta, cases, userAgent: navigator.userAgent, isolated: globalThis.crossOriginIsolated }
  },
  screen: (term: RemoteTerminal): string => readScreen(term.screen),
}
;(globalThis as unknown as { __sb: typeof api }).__sb = api
export type RemoteApi = typeof api
