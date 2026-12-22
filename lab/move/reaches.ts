/** Main's unit test files whose modules, at any depth, include `target`. */
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { Glob } from "bun"

const cache = new Map<string, string[]>()
function importsOf(file: string): string[] {
  const known = cache.get(file)
  if (known) return known
  const out: string[] = []
  cache.set(file, out)
  // `new URL("./x.ts", import.meta.url)` is how a test starts a Worker.
  for (const match of readFileSync(file, "utf8").matchAll(/(?:from\s+|import\s*\(\s*|import\s+|new URL\(\s*)["'](\.[^"']+)["']/g)) {
    const path = resolve(dirname(file), match[1]!)
    const source = existsSync(path) ? path : path.replace(/\.js$/, ".ts")
    if (source.endsWith(".ts") && existsSync(source)) out.push(source)
  }
  return out
}
export function testsReaching(root: string, target: string): string[] {
  const goal = resolve(root, target)
  return Array.from(new Glob("tests/**/*.test.ts").scanSync(root)).sort().filter((file) => {
    const seen = new Set([resolve(root, file)])
    for (const at of seen) for (const next of importsOf(at)) seen.add(next)
    return seen.has(goal)
  })
}
if (import.meta.main) console.log(testsReaching(process.argv[2]!, process.argv[3]!).join("\n"))
