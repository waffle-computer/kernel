/** What the site of `page-calls` answers beside its files. */
import { join } from "node:path"
import { ASKED, GUARDED_RUNNER, LATE_ADAPTER, SCRIPTS } from "../page/api/adapters/asked.ts"

const GUIDE = join(import.meta.dir, "../../../../../docs/guides/program-adapters.md")
/** Stands in the guide for the reader's own adapter. */
const EXAMPLE = "https://example.com/scripts.js"

/** The header as the guide gives it, for this site. */
async function policyFor(site: string): Promise<string> {
  const [, policy] = /^Content-Security-Policy: (.+)$/m.exec(await Bun.file(GUIDE).text()) ?? []
  if (!policy?.includes(EXAMPLE)) throw new Error(`${GUIDE} has no header for ${EXAMPLE}`)
  return policy.replace(EXAMPLE, new URL(SCRIPTS, site).href)
}
/** Pages of other origins may read it too. */
const forAll = (body: string, type: string): Response =>
  new Response(body, { headers: { "Content-Type": type, "Access-Control-Allow-Origin": "*" } })
async function guardedRunner(site: string): Promise<Response> {
  const { body } = await fetch(new URL("/runner.js", site))
  const policy = await policyFor(site)
  return new Response(body, {
    headers: { "Content-Type": "text/javascript", "Content-Security-Policy": policy },
  })
}

/** How often somebody has asked for each of these. */
const late = new Map<string, number>()
function lateAdapter(path: string): Response {
  const name = path.slice(LATE_ADAPTER.length, path.lastIndexOf("."))
  const asked = late.get(name) ?? 0
  if (path.endsWith(".txt")) return new Response(String(asked))
  late.set(name, asked + 1)
  if (asked === 0) return new Response("not yet", { status: 503 })
  return forAll("export default () => ({ imports: {} })", "text/javascript")
}

export async function answerTo(path: string, site: () => string): Promise<Response | undefined> {
  if (path === ASKED.module) return forAll("export default 1", "text/javascript")
  if (path === ASKED.data) return forAll("1", "application/json")
  if (path.startsWith(LATE_ADAPTER)) return lateAdapter(path)
  return path === GUARDED_RUNNER ? guardedRunner(site()) : undefined
}
