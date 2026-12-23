/**
 * Waffle OS's real desktop on this kernel, used as a person would: is `init` the first process, does it answer the page, does
 * `hostctl` reach the page through the control socket, and can `init` start and end the shell of a second window?
 * Usage: bun check.ts ENGINE FOLDER_OF_THE_BUILT_PAGE [HOW,...]
 */
import { mkdtemp, rm } from "node:fs/promises"
import { ENGINES, type Engine, PLAYWRIGHT, settingsOf } from "../../home/browsers.ts"

const [engine, folder, hows = "beside,first"] = process.argv.slice(2) as [Engine, string, string?]
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
const LIMIT_MS = 5_000
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    const file = Bun.file(`${folder}${pathname === "/" ? "/index.html" : pathname}`)
    return (await file.exists()) ? new Response(file, { headers: HEADERS }) : new Response("Not found", { status: 404, headers: HEADERS })
  },
})
interface Page {
  goto(url: string): Promise<unknown>
  reload(): Promise<unknown>
  evaluate<T, A>(work: (arg: A) => T, arg: A): Promise<Awaited<T>>
  on(name: string, work: (arg: Error) => void): void
  readonly keyboard: { type(text: string): Promise<void>; press(key: string): Promise<void> }
}
/** A page that is being loaded again shows nothing yet. */
const NAVIGATES = /context was destroyed|navigation/i
const linesOf = (page: Page): Promise<string> => shownBy(page).catch((error: Error) => {
  if (!NAVIGATES.test(error.message)) throw error
  return ""
})
const shownBy = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const url = performance.getEntriesByType("resource").find(({ name }) => /\/assets\/desktop-.*\.js$/.test(name))?.name
    // The desktop's module depends on the page's entry module, which must not run before the page is there.
    if (!url || !document.querySelector<HTMLElement>("#bootloader")?.hidden) return ""
    const { visibleLines } = (await import(url)) as { visibleLines(): readonly string[] }
    return visibleLines().map((line) => line.trimEnd()).join("\n").trimEnd()
  }, undefined)

let bad = 0
let how = ""
function tell(name: string, ok: boolean, detail = ""): void {
  if (!ok) bad++
  console.log(`${ok ? "ok  " : "FAIL"} ${engine} ${how}: ${name}${ok ? "" : ` ${JSON.stringify(detail.slice(-600))}`}`)
}
async function until(page: Page, name: string, match: (text: string) => boolean): Promise<string> {
  const end = performance.now() + LIMIT_MS
  let text = ""
  while (performance.now() < end) {
    text = await linesOf(page)
    if (match(text)) break
    await Bun.sleep(30)
  }
  tell(name, match(text), text)
  return text
}
const atPrompt = (text: string): boolean => /~ \$$/.test(text)
/** The words of the page itself, such as its message when the system is off. */
const wordsOf = (page: Page): Promise<string> => page.evaluate(() => document.body.innerText, undefined)
interface Ended { readonly outcome: object; readonly left: number }
/** How the last system of this page ended. The page notes it before it is loaded again. */
const endOf = (page: Page): Promise<Ended | undefined> => page.evaluate(() => JSON.parse(sessionStorage.getItem("lab:ended") ?? "null") ?? undefined, undefined)
async function ends(page: Page, name: string, line: string, action: string, isOver: () => Promise<boolean>): Promise<void> {
  await page.evaluate(() => sessionStorage.removeItem("lab:ended"), undefined)
  await page.keyboard.type(line)
  await page.keyboard.press("Enter")
  const end = performance.now() + LIMIT_MS
  while (!(await isOver().catch(() => false)) && performance.now() < end) await Bun.sleep(30)
  tell(name, await isOver(), await wordsOf(page))
  const ended = await endOf(page)
  tell(`${name}: the page learned it, and nobody is left`, Bun.deepEquals(ended, { outcome: { kind: "power-action", action }, left: 0 }), JSON.stringify(ended))
}
/** `init` ends the whole desktop: first to start again, and then for good. */
async function shutdown(page: Page): Promise<void> {
  await command(page, "programs run beside the shell", "cat >/dev/null & (while :; do :; done) & echo last >last; echo started", /^started/m)
  const old = await page.evaluate(() => performance.timeOrigin, undefined)
  await ends(page, "reboot starts the system again", "reboot", "reboot", async () => (await page.evaluate(() => performance.timeOrigin, undefined)) !== old)
  await until(page, "after the restart there is a prompt", atPrompt)
  await command(page, "what was written before the restart is there", "cat last; ls /proc | grep -c '^[0-9]'", /^last/m)
  await listens(page)
  await ends(page, "poweroff turns it off", "poweroff", "poweroff", async () => /System halted\./.test(await wordsOf(page)))
  await page.evaluate(() => Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Boot")!.click(), undefined)
  await until(page, "its button starts it again", atPrompt)
}
/** What the command wrote is between its line and the next prompt. */
async function command(page: Page, name: string, line: string, match: RegExp): Promise<void> {
  await page.keyboard.type(`clear; ${line}`)
  await page.keyboard.press("Enter")
  await until(page, name, (text) => match.test(text) && atPrompt(text))
}
const listens = (page: Page): Promise<number | undefined> =>
  page.evaluate(async (limitMs) => {
    const end = performance.now() + limitMs
    const mark = () => performance.getEntriesByName("lab:init-listens")[0]?.startTime
    while (mark() === undefined && performance.now() < end) await new Promise((resolve) => setTimeout(resolve, 20))
    return mark()
  }, LIMIT_MS)

async function check(page: Page): Promise<void> {
  await until(page, "the first shell is at its prompt", atPrompt)
  const ms = await listens(page)
  tell("init reports its first message to the page", ms !== undefined)
  await command(page, "process 1 is there", "kill -0 1; echo $?", /^0$/m)
  await command(page, "status goes to the page and back", "status; echo code=$?", /code=0/)
  await command(page, "pkg list shows the programs", "pkg list | grep -c bash; echo code=$?", /^1\ncode=0/m)
  await command(page, "save writes everything to the disk", "echo kept >kept; save; echo code=$?", /code=0/)
  await command(page, "a refused request ends with an error", "pkg install nothing; echo code=$?", /code=[1-9]/)
  await page.evaluate(() => {
    const open = Array.from(document.querySelectorAll("button")).find((button) => /New terminal/.test(`${button.title} ${button.textContent}`))
    open!.click()
  }, undefined)
  await until(page, "a second window has a shell", (text) => atPrompt(text) && !text.includes("code="))
  await command(page, "init is the parent of its shell", "echo parent=$PPID; tty; tty </dev/tty", /parent=1$/m)
  await command(page, "job control works in it", "cat & jobs; kill %1; wait; jobs; echo done", /Running[^]*Terminated[^]*^done/m)
  await page.keyboard.type("exit")
  await page.keyboard.press("Enter")
  await until(page, "after exit the first window is there again", (text) => atPrompt(text) && text.includes("code="))
  await page.reload()
  await until(page, "the first shell is at its prompt after a reload", atPrompt)
  tell("init listens again after a reload", (await listens(page)) !== undefined)
  await command(page, "the saved file is there", "cat kept; status >/dev/null; echo code=$?", /^kept\ncode=0/m)
  await shutdown(page)
}
const playwright = await import(PLAYWRIGHT)
for (how of hows.split(",")) {
  // Without a profile on the disk, WebKit keeps no files.
  const profile = await mkdtemp(`${process.env.LAB_SCRATCH ?? "/work/tmp"}/start-check-`)
  const context = await playwright[engine].launchPersistentContext(profile, { executablePath: ENGINES[engine], headless: true, viewport: { width: 1280, height: 800 }, ...settingsOf(engine) })
  const page: Page = context.pages()[0] ?? (await context.newPage())
  page.on("pageerror", (error) => tell("no error in the page", false, error.message))
  await page.goto(`http://127.0.0.1:${server.port}/?init=${how}`)
  await check(page)
  await context.close()
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}
server.stop(true)
process.exit(bad ? 1 : 0)
