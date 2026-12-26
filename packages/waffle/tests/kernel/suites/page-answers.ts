/** What the site of `page-calls` answers beside its files. */
import { join } from "node:path"
import { ASKED, GUARDED_RUNNER, SCRIPTS } from "../page/api/adapters/asked.ts"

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

export async function answerTo(path: string, site: () => string): Promise<Response | undefined> {
  if (path === ASKED.module) return forAll("export default 1", "text/javascript")
  if (path === ASKED.data) return forAll("1", "application/json")
  return path === GUARDED_RUNNER ? guardedRunner(site()) : undefined
}
