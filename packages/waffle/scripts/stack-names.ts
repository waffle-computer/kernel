/**
 * Puts the original private names back into a stack trace from an installed `@waffle-os/runtime`.
 *
 *   node node_modules/@waffle-os/runtime/dist/scripts/stack-names.js trace.txt
 *
 * The npm package shortens TypeScript `private` names. `stack-names.json` lists them by file.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { SourceMap } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

/** Where the package keeps its table. A Git checkout has none, because its names are original. */
export const NAME_TABLE = "stack-names.json"
const MAP_SUFFIX = ".map"
const STANDARD_INPUT = 0
/** Chromium writes `name (file:1:2)`. Firefox and Safari write `name@file:1:2`. */
const LOCATION = /(?:[^\s()@]*@(?=[a-z][a-z-]*:|\/))?(([^\s()]+):(\d+):(\d+))/
const SHORT_NAME = /(?<![\w$])\$[a-zA-Z]+(?![\w$])/g

/** Original names by package file and short name. */
export type NameTable = Readonly<Record<string, Readonly<Record<string, string>>>>
/** Source maps, each with the path of the file it describes. */
export type SourceMaps = readonly { readonly path: string; readonly map: SourceMap }[]

interface Line {
  readonly text: string
  /** The file position in a stack frame, moved through a source map when there is one. */
  readonly location?: string
  readonly start: number
  readonly end: number
  readonly names?: Readonly<Record<string, string>>
}

const pathSegments = (path: string): readonly string[] =>
  path
    .replace(/[?#].*$/, "")
    .replaceAll("\\", "/")
    .split("/")

/** Finds the package file a path ends in, whether it names the source or its Node build. */
function namesFor(path: string, table: NameTable): Readonly<Record<string, string>> | undefined {
  const segments = pathSegments(path.replace(/\.js(?=$|[?#])/, ".ts"))
  for (let from = 0; from < segments.length; from++) {
    const names = table[segments.slice(from).join("/")]
    if (names) return names
  }
  return undefined
}

/** How many path segments two paths share, counted from the end. */
function sharedSegments(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length)
  for (let shared = 0; shared < length; shared++)
    if (left.at(-1 - shared) !== right.at(-1 - shared)) return shared
  return length
}

/** The maps whose path ends most like the frame's. */
function mapsFor(path: string, maps: SourceMaps): readonly SourceMap[] {
  const frame = pathSegments(path)
  const fits = maps.map(({ path, map }) => ({
    map,
    shared: sharedSegments(frame, pathSegments(path)),
  }))
  const most = Math.max(0, ...fits.map(({ shared }) => shared))
  return fits.filter(({ shared }) => shared > 0 && shared === most).map(({ map }) => map)
}

function originalLocation(map: SourceMap | undefined, line: number, column: number) {
  const entry = map?.findEntry(line - 1, column - 1)
  if (!entry || !("originalSource" in entry)) return undefined
  const { originalSource, originalLine, originalColumn } = entry
  return {
    path: originalSource,
    text: `${originalSource}:${originalLine + 1}:${originalColumn + 1}`,
  }
}

function readLine(text: string, table: NameTable, maps: SourceMaps): Line {
  const found = LOCATION.exec(text)
  if (!found) return { text, start: text.length, end: text.length }
  const [match, location = "", path = "", line, column] = found
  const end = found.index + match.length
  const fitting = mapsFor(path, maps)
  // Any one of several maps could be wrong, so the frame stays as it is.
  if (fitting.length > 1) return { text, location, start: end - location.length, end }
  const original = originalLocation(fitting[0], Number(line), Number(column))
  return {
    text,
    location: original?.text ?? location,
    start: end - location.length,
    end,
    names: namesFor(original?.path ?? path, table),
  }
}

/** Restores private names, and positions when a source map covers the file. */
export function restoreNames(trace: string, table: NameTable, maps: SourceMaps): string {
  const lines = trace.split("\n").map((line) => readLine(line, table, maps))
  return lines
    .map((line, index) => {
      // An error message names members of the class that threw, which the frame below it holds.
      const frame = line.location ? line : lines.slice(index).find((next) => next.location)
      const restore = (text: string) =>
        text.replace(SHORT_NAME, (short) => frame?.names?.[short] ?? short)
      const { text, start, end, location = "" } = line
      return restore(text.slice(0, start)) + location + restore(text.slice(end))
    })
    .join("\n")
}

/** Reads every source map below the given directories. */
function readMaps(directories: readonly string[]): SourceMaps {
  const maps: { path: string; map: SourceMap }[] = []
  for (const directory of directories.filter((path) => existsSync(path))) {
    for (const path of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      if (!path.endsWith(MAP_SUFFIX)) continue
      const payload = JSON.parse(readFileSync(join(directory, path), "utf8"))
      const described = join(directory, path.slice(0, -MAP_SUFFIX.length))
      maps.push({ path: described, map: new SourceMap(payload) })
    }
  }
  return maps
}

/** This file runs from `scripts/` as TypeScript and from `dist/scripts/` as JavaScript. */
function packageRoot(): string {
  const parent = dirname(dirname(fileURLToPath(import.meta.url)))
  return existsSync(join(parent, "package.json")) ? parent : dirname(parent)
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { maps: { type: "string", multiple: true, default: [] } },
  })
  const root = packageRoot()
  const path = join(root, NAME_TABLE)
  if (!existsSync(path)) console.error("This copy of the runtime keeps its original names.")
  const table: NameTable = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}
  const trace = readFileSync(positionals[0] ?? STANDARD_INPUT, "utf8")
  process.stdout.write(
    restoreNames(trace, table, readMaps([join(root, "dist")].concat(values.maps))),
  )
}

if (import.meta.main) main()
