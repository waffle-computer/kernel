/**
 * A workspace that version 0.0.212 has saved, in the site of an app that has this version now. Nothing here can read it, so the app has to
 * hear that, and every byte has to stay for the old version, which copies the files out.
 */
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import type { PackageOps } from "../hosts/package-page.ts"
import type { OlderApp } from "../older-app/main.ts"
import { When } from "../runner/names.ts"
import { buildOlderApp, OLDER, olderFile } from "../runner/older-app.ts"
import { TestPage } from "../runner/page.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** The global of both pages. */
const GLOBAL = "app"
const LIMIT_MS = 2 * MINUTE_MS
const WRITTEN = ["a person's note", true, "folder/large"]
const refusalOf = (name: string): string =>
  `UnsupportedFormatError: The workspace "${name}" was saved by an older version of Waffle, ` +
  "and this version can't read it. It is untouched. " +
  "Open it with @waffle-os/runtime 0.0.212 to copy its files out, or use another name."

type Calls = Readonly<Record<string, (...args: never[]) => unknown>>
type Ask<App extends Calls> = <Name extends keyof App & string>(
  op: Name,
  ...args: Parameters<App[Name]>
) => Promise<Awaited<ReturnType<App[Name]>>>
const askIn =
  <App extends Calls>(tab: TestPage): Ask<App> =>
  (op, ...args) =>
    tab.evaluate(
      ([name, rest]: [string, unknown[]]) =>
        (globalThis as unknown as { app: Record<string, (...args: unknown[]) => never> }).app[
          name
        ]!(...rest),
      [op, args],
    )
/** Runs in the page. Every file and folder of the site, a file with its size and what is in it. */
async function listSite(): Promise<Readonly<Record<string, string>>> {
  type Listed = FileSystemDirectoryHandle & {
    values(): AsyncIterable<FileSystemDirectoryHandle | FileSystemFileHandle>
  }
  const all: Record<string, string> = {}
  const describe = async (handle: FileSystemFileHandle): Promise<string> => {
    const bytes = await (await handle.getFile()).arrayBuffer()
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
    return `${bytes.byteLength} bytes, ${digest.join(".")}`
  }
  const visit = async (folder: FileSystemDirectoryHandle, path: string): Promise<void> => {
    for await (const entry of (folder as Listed).values()) {
      const at = `${path}/${entry.name}`
      all[at] = entry.kind === "file" ? await describe(entry as FileSystemFileHandle) : "folder"
      if (entry.kind === "directory") await visit(entry as FileSystemDirectoryHandle, at)
    }
  }
  await visit(await navigator.storage.getDirectory(), "")
  return all
}

/** The app with the old version, in a tab of its own that is closed after `work`. */
async function inOlder<T>(tab: TestPage, work: (ask: Ask<OlderApp>) => Promise<T>): Promise<T> {
  const older = await tab.another()
  await navigateTestPage(older.page, new URL(OLDER, tab.url).href)
  await older.whenReady(older.page)
  const answer = await work(askIn<OlderApp>(older))
  await older.page.close()
  return answer
}
const unlike = (what: string, got: unknown, wanted: unknown): string | undefined =>
  Bun.deepEquals(got, wanted)
    ? undefined
    : `${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`

async function staysWhole(
  tab: TestPage,
  name: string,
  isDisposed: boolean,
): Promise<string | undefined> {
  await inOlder(tab, async (ask) => {
    await ask("start", name)
    await ask("write")
    if (isDisposed) await ask("stop")
  })
  const before = await tab.evaluate(listSite, undefined)
  const ask = askIn<PackageOps>(tab)
  const options = { filesystem: { storage: "opfs", name } } as const
  const said = [await ask("erase", name), await ask("start", options), await ask("start", options)]
  const second = await tab.another()
  said.push(await askIn<PackageOps>(second)("start", options), await ask("erase", name))
  await second.page.close()
  const after = await tab.evaluate(listSite, undefined)
  const read = await inOlder(tab, async (older) => {
    await older("start", name)
    const files = await older("read")
    await older("stop")
    return files
  })
  return (
    unlike(
      "what the app hears",
      said,
      said.map(() => refusalOf(name)),
    ) ??
    unlike("the site's files", after, before) ??
    unlike("what the old version reads", read, WRITTEN)
  )
}
/** As `docs/reference/compatibility.md` says. */
async function moves(tab: TestPage): Promise<string | undefined> {
  const [laid, backup] = await inOlder(tab, async (ask) => {
    await ask("start", "move")
    const all = [await ask("lay"), await ask("backUp")] as const
    await ask("stop")
    return all
  })
  const ask = askIn<PackageOps>(tab)
  const options = { filesystem: { storage: "opfs", name: "move-2" } } as const
  const why = await ask("start", options)
  if (why !== undefined) return why
  await ask("restore", backup)
  await ask("stop")
  await tab.reload()
  await ask("start", options)
  const restored = await ask("describe")
  await ask("stop")
  return unlike("the restored files", restored, laid)
}

interface Case {
  readonly name: string
  work(tab: TestPage): Promise<string | undefined>
}
const CASES: readonly Case[] = [
  { name: "a workspace that was closed", work: (tab) => staysWhole(tab, "notes", true) },
  {
    name: "a workspace whose page was closed without the end of its runtime",
    work: (tab) => staysWhole(tab, "my.app 100% ü", false),
  },
  { name: "its files move to a new workspace", work: moves },
]
async function olderWorkspace(run: TestRun): Promise<void> {
  const chosen = run.choose(CASES)
  if (chosen.length === 0) return
  const respond = (path: string): Promise<Response | undefined> => olderFile(run.plan.folder, path)
  const tab = await TestPage.open(run, Site.Package, { ready: GLOBAL, respond })
  for (const { name, work } of chosen)
    await run.test(name, () => work(tab), {
      limitMs: LIMIT_MS,
      recover: () => tab.reload(),
    })
}
const suite: Suite = {
  about: "A workspace that version 0.0.212 has saved is refused, and stays as it is",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Package,
  build: buildOlderApp,
  run: olderWorkspace,
}
export default suite
