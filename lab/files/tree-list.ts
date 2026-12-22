/** bun tree-list.ts DIR OUT.json: names, sizes and links of a directory tree, for `run.ts --page large` through LAB_TREE. No contents. */
import { readdirSync, readlinkSync, statSync } from "node:fs"
import { join } from "node:path"
import type { TreeList } from "./src/bench/large-worker.ts"

const [from, to] = Bun.argv.slice(2) as [string, string]
const list: TreeList = { directories: [], files: [], links: [] }
/** Directories have numbers in the order they are listed. The top one is 0 and has no name. */
function walk(path: string, number: number): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const at = join(path, entry.name)
    if (entry.isSymbolicLink()) list.links.push([number, entry.name, readlinkSync(at)])
    else if (entry.isFile()) list.files.push([number, entry.name, statSync(at).size])
    else if (entry.isDirectory()) {
      list.directories.push([number, entry.name])
      walk(at, list.directories.length)
    }
  }
}
walk(from, 0)
await Bun.write(to, JSON.stringify(list))
console.log(list.directories.length, "directories", list.files.length, "files", list.links.length, "links", Math.round(list.files.reduce((sum, [, , size]) => sum + size, 0) / 2 ** 20), "MiB")
