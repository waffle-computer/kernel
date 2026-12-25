/** What a page loads before it has a runtime. */
import { basename } from "node:path"
import { fileURLToPath } from "node:url"
import type { BunPlugin } from "bun"
import { expect, test } from "bun:test"

const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url))
const ENTRY = `${PACKAGE}kernel/page/api/index.ts`
/** Of each a text that nobody else has. */
const LATE: Readonly<Record<string, string>> = {
  "what starts and ends Workers": "endResting() {",
  "what buries them": "async condemn(",
  "the page's process": "class PageProcess",
  "its files": "class PageStore",
  "its calls about files": "class FileCalls ",
  "what installs programs": "class Installer ",
  "what a page knows of them": "class Collection ",
  "what loads them": "class Payload ",
  "its watches": "class PageWatches",
  "its folders": "class Folder ",
  "their open files": "class OpenedFile ",
  "their locks": "class FileLocks ",
  "how they replace files": "class Replacing ",
  "names that come later": "class LateNames",
  "where those may be": "directoriesIn(",
  "what mounts other file systems": "class Mounts ",
  "what erases a volume": "This page has no OPFS volumes",
  "directories that are held open": "class Directories ",
  "its end of connections": "class Outside ",
  "its services for programs": "class LocalService ",
  "its list of servers": "class ServerList ",
  "what finds addresses for it": "class NameService ",
}
const AT_ONCE = "import-statement"

const receipts: BunPlugin = {
  name: "prepared receipt",
  setup(build) {
    const path = `${PACKAGE}interrupt/prepared.ts`
    build.onResolve({ filter: /^#prepared-receipt$/ }, () => ({ path }))
  },
}
/** The code that has to be there before the first line of `entry` runs, and the code of all other files. */
async function codeOf(entry: string): Promise<{ atOnce: string; later: string }> {
  const { outputs } = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    splitting: true,
    plugins: [receipts],
  })
  const code = new Map<string, string>()
  for (const output of outputs) code.set(basename(output.path), await output.text())
  const files = new Set(
    outputs.filter(({ kind }) => kind === "entry-point").map(({ path }) => basename(path)),
  )
  const scanner = new Bun.Transpiler({ loader: "js" })
  for (const file of files)
    for (const { path, kind } of scanner.scanImports(code.get(file)!))
      if (kind === AT_ONCE) files.add(basename(path))
  const textOf = (isAtOnce: boolean): string =>
    Array.from(code, ([file, text]) => (files.has(file) === isAtOnce ? text : "")).join("\n")
  return { atOnce: textOf(true), later: textOf(false) }
}

test("a page loads what only a runtime needs when one starts", async () => {
  const { atOnce, later } = await codeOf(ENTRY)
  expect(atOnce).toContain("function createRuntime(")
  const isIn = (code: string) => Object.keys(LATE).filter((what) => code.includes(LATE[what]!))
  expect(isIn(later)).toEqual(Object.keys(LATE))
  expect(isIn(atOnce)).toEqual([])
})
