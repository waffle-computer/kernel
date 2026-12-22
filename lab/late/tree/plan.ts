/**
 * The tree for the tests with 100,000 files: a real `node_modules` (87,000 names, only names and sizes were kept) and as
 * much of it again as is missing. The contents are made up, and files end at 16 KiB.
 */
import { readFile } from "node:fs/promises"

const LIST = process.env.LAB_TREE ?? "/work/cache/waffle-redesign/large-tree.json"
const FILES = 100_000
const MOST_BYTES = 16_384

interface List {
  /** Each by its parent's number: 0 is the top, and the others count from 1 in the order of the list. */
  readonly directories: readonly (readonly [parent: number, name: string])[]
  readonly files: readonly (readonly [parent: number, name: string, size: number])[]
  readonly links: readonly (readonly [parent: number, name: string, target: string])[]
}
export interface Plan {
  readonly directories: readonly string[]
  readonly files: readonly (readonly [path: string, size: number])[]
  readonly links: readonly (readonly [path: string, target: string])[]
}

/** The list under `top`, without the directories after `most` and what is in them. */
function under(top: string, { directories, files, links }: List, most = Infinity): Plan {
  const paths = [top]
  for (const [parent, name] of directories.slice(0, most)) paths.push(`${paths[parent]}/${name}`)
  const isIn = ([parent]: readonly [number, ...unknown[]]): boolean => parent < paths.length
  return {
    directories: paths,
    files: files.filter(isIn).map(([parent, name, size]) => [`${paths[parent]}/${name}`, Math.min(size, MOST_BYTES)]),
    links: links.filter(isIn).map(([parent, name, target]) => [`${paths[parent]}/${name}`, target]),
  }
}
export async function planOf(files = FILES): Promise<Plan> {
  const list = JSON.parse(await readFile(LIST, "utf8")) as List
  /** So many directories have at least that many files. */
  const enough = (wanted: number): number => {
    const parents = list.files.map(([parent]) => parent).toSorted((a, b) => a - b)
    return parents[wanted] ?? list.directories.length
  }
  const first = under("app/node_modules", list, enough(files))
  const second = under("tool/node_modules", list, enough(Math.max(0, files - list.files.length)))
  return {
    directories: ["app", "tool"].concat(first.directories, second.directories),
    files: first.files.concat(second.files).slice(0, files),
    links: first.links.concat(second.links),
  }
}

/** Lines that name the file and count, so that no two files are the same and a wrong page is seen. To git's own files they are comments. */
export function contentsOf(path: string, size: number): Uint8Array {
  const line = `${path}`.slice(-40)
  let text = ""
  for (let i = 0; text.length < size; i++) text += `# ${i} ${line}\n`
  return new TextEncoder().encode(text).subarray(0, size)
}
