import { resolve } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { navigateTestPage } from "../../testing/browser-navigation.js"
import {
  browserBundle,
  type BrowserRunnerLifecycle,
} from "../../testing/browser-runner-lifecycle.js"
import { within } from "../../testing/storage-runner-request.js"
import { PresenceRole } from "../../vfs/ownership/presence.js"
import type { PresencePageApi, PresenceSnapshot } from "../workspace-presence-browser.js"

export interface PageHandle {
  readonly __waffleWorkspacePresence: PresencePageApi
}

const PAGE_HTML =
  '<!doctype html><meta charset="utf-8"><script type="module" src="/presence-cases.js"></script>'
/** Hang cap for a role change; the follower's failover includes the storage handoff budget. */
export const ROLE_CAP_MS = 45_000
/** Hang cap for one call into a page, a wait for a role included. */
const CALL_CAP_MS = 2 * ROLE_CAP_MS

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export async function waitForModule(page: Page): Promise<Page> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const ready = await page.evaluate(() =>
      Boolean((globalThis as unknown as Partial<PageHandle>).__waffleWorkspacePresence),
    )
    if (ready) return page
    await page.waitForTimeout(10)
  }
  throw new Error("Timed out waiting for workspace-presence-browser module")
}

export async function openReadyPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage()
  await navigateTestPage(page, origin)
  return waitForModule(page)
}

/** Join the workspace of a named persistent root, which needs no catalog row to outlive a clear. */
export function joinNamed(page: Page, name: string): Promise<void> {
  const call = page.evaluate(
    (target) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.joinNamed(target),
    name,
  )
  return within(call, CALL_CAP_MS, `joining ${name}`)
}

export function waitForSettled(page: Page, role: PresenceRole): Promise<PresenceSnapshot> {
  const call = page.evaluate(
    ([target, cap]) =>
      (globalThis as unknown as PageHandle).__waffleWorkspacePresence.waitForSettled(target, cap),
    [role, ROLE_CAP_MS] as const,
  )
  return within(call, CALL_CAP_MS, `the wait for the role ${role}`)
}

/**
 * Wait until `page`'s runtime, which saved a file, has taken its space reserve: the last thing it
 * does to its storage by itself. The site's data cleared after that, it keeps its files open until
 * another page asks it or it closes.
 */
export function waitForReserve(page: Page): Promise<void> {
  const call = page.evaluate(
    (cap) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.waitForReserve(cap),
    ROLE_CAP_MS,
  )
  return within(call, CALL_CAP_MS, "the wait for the space reserve")
}

export function snapshot(page: Page): Promise<PresenceSnapshot> {
  const call = page.evaluate(() =>
    (globalThis as unknown as PageHandle).__waffleWorkspacePresence.snapshot(),
  )
  return within(call, CALL_CAP_MS, "reading the page's role")
}

export function write(page: Page, path: string, text: string): Promise<void> {
  const call = page.evaluate(
    ([target, content]) =>
      (globalThis as unknown as PageHandle).__waffleWorkspacePresence.write(target, content),
    [path, text] as const,
  )
  return within(call, CALL_CAP_MS, `writing ${path}`)
}

export function read(page: Page, path: string): Promise<string> {
  const call = page.evaluate(
    (target) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.read(target),
    path,
  )
  return within(call, CALL_CAP_MS, `reading ${path}`)
}

/** Poll `read` until `done` holds for its value, or fail with `what` after the role cap. */
export async function waitFor<T>(
  page: Page,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  what: string,
): Promise<T> {
  const deadline = performance.now() + ROLE_CAP_MS
  let value = await read()
  while (!done(value)) {
    if (performance.now() > deadline)
      throw new Error(`Timed out waiting until ${what}: ${JSON.stringify(value)}`)
    await page.waitForTimeout(20)
    value = await read()
  }
  return value
}

/** `follower` follows `leader`'s ready runtime, so it waits on nothing. */
export function assertFollows(
  follower: PresenceSnapshot,
  leader: PresenceSnapshot,
  what: string,
): void {
  assert(
    follower.state.role === PresenceRole.Follower &&
      follower.state.wait === undefined &&
      follower.state.leaderId === leader.state.leaderId,
    `${what}: expected to follow ${leader.state.leaderId}, saw ${JSON.stringify(follower.state)}`,
  )
}

/** Only a follower that heard this leader's `intact` must end without starting after a clear. */
export async function followBeforeClear(follower: Page, leader: Page, name: string): Promise<void> {
  const led = await snapshot(leader)
  await joinNamed(follower, name)
  const ready = await waitFor(
    follower,
    () => snapshot(follower),
    (seen) => seen.followsIntact,
    `the follower receives intact from ${led.state.leaderId} before clearing ${name}`,
  )
  assertFollows(ready, led, "Before clearing the site")
}

export async function assertOutdated(page: Page, starts: number, what: string): Promise<void> {
  const ended = await waitForSettled(page, PresenceRole.Ended)
  assert(
    ended.error?.includes("Reload the page") && ended.starts === starts,
    `${what} did not end for a reload: ${JSON.stringify(ended)}`,
  )
}

/** Wait until one of `pages` leads and the others follow it, and answer the leader. */
export async function electedLeader(pages: readonly Page[]): Promise<Page> {
  const [first] = pages
  assert(first, "No page to lead")
  const states = await waitFor(
    first,
    () => Promise.all(pages.map(snapshot)),
    (seen) => seen.some(({ state }) => state.role === PresenceRole.Leader),
    "one of the pages leads",
  )
  const leader = pages[states.findIndex(({ state }) => state.role === PresenceRole.Leader)]!
  const led = await waitForSettled(leader, PresenceRole.Leader)
  for (const page of pages)
    if (page !== leader)
      assertFollows(await waitForSettled(page, PresenceRole.Follower), led, "the other new page")
  return leader
}

/** Serve the page these helpers drive, its filesystem and OPFS I/O Workers, and `more` routes. */
export async function servePresencePages(
  lifecycle: BrowserRunnerLifecycle,
  more: Record<string, Blob> = {},
): Promise<string> {
  const bundle = (path: string) => browserBundle(resolve(import.meta.dir, path))
  return lifecycle.serve({
    ...more,
    "/": PAGE_HTML,
    "/presence-cases.js": await bundle("../workspace-presence-browser.ts"),
    "/fs-worker.js": await bundle("../../browser/fs-worker.ts"),
    "/browser/opfs-io-worker.ts": await bundle("../../browser/opfs-io-worker.ts"),
  })
}
