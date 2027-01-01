/**
 * How the pages of the suite `page-life` that the browser keeps note what they see. Playwright can't ask a page anything that comes back
 * like this. So they go their way by themselves, and any page can read their notes.
 */
import { Elsewhere } from "./kept-plan.ts"

const NOTES = "kept-page"
const LOOK_MS = 20
const LEAVES = "leaves"
const STOPPED = "freeze"

export const notes = (): readonly string[] =>
  JSON.parse(localStorage.getItem(NOTES) ?? "[]") as string[]
export const note = (line: string): void =>
  localStorage.setItem(NOTES, JSON.stringify(notes().concat(line)))
export const forget = (): void => localStorage.removeItem(NOTES)
const count = (what: string): number => notes().filter((line) => line.startsWith(what)).length

export function goElsewhere(where: Elsewhere): void {
  note(LEAVES)
  location.assign(where)
}
/** `more`: what else to note then. The browser stops the page only after that. Called after the runtime has its own listeners. */
export function noteStop(more: () => string): void {
  document.addEventListener("freeze", () => note(`${STOPPED} ${more()}`))
}
export function whenBack(goOn: () => Promise<void>): void {
  globalThis.addEventListener("pageshow", (event) => {
    if (event instanceof PageTransitionEvent && event.persisted) void comeBack(goOn)
  })
}
async function comeBack(goOn: () => Promise<void>): Promise<void> {
  note("back")
  try {
    await goOn()
  } catch (error) {
    note(String(error))
  }
}
/** Only once the page before it is stopped, or the browser would not have to keep it. */
async function goBack(): Promise<void> {
  while (count(STOPPED) < count(LEAVES))
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
  history.back()
}
/**
 * Somebody went back, and the browser had to load the page anew. Every page of these suites comes by here. One that nobody went back to
 * doesn't ask for `localStorage` here: there are cases about when the runtime itself asks for it.
 */
function noteNewPage(): void {
  const [how] = performance.getEntriesByType("navigation") as (PerformanceNavigationTiming & {
    readonly notRestoredReasons?: unknown
  })[]
  if (how?.type !== "back_forward" || count(LEAVES) === 0) return
  note(`not kept: ${JSON.stringify(how.notRestoredReasons)}`)
}
if (location.search === Elsewhere.GoesBack) void goBack()
else noteNewPage()
