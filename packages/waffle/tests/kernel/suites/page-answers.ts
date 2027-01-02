/** What the site of `page-calls` answers beside its files. */
import { join } from "node:path"
import {
  ASKED,
  GUARDED_RUNNER,
  HELD_ADAPTER,
  LATE_ADAPTER,
  SCRIPTS,
} from "../page/api/adapters/asked.ts"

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

interface Late {
  /** The held download, until the test lets it finish. */
  request?: AbortSignal
  /** How often somebody has asked for it. */
  asked: number
  readonly go: PromiseWithResolvers<void>
}
const late = new Map<string, Late>()
function lateBy(name: string): Late {
  const known = late.get(name) ?? { asked: 0, go: Promise.withResolvers<void>() }
  late.set(name, known)
  return known
}
async function lateAdapter(path: string, signal: AbortSignal): Promise<Response> {
  const known = lateBy(path.slice(LATE_ADAPTER.length, path.lastIndexOf(".")))
  if (path.endsWith(".aborted")) return new Response(String(known.request?.aborted))
  if (path.endsWith(".txt")) return new Response(String(known.asked))
  if (path.endsWith(".go")) return new Response(String(known.go.resolve()))
  if (known.asked++ > 0) return forAll("export default () => ({ imports: {} })", "text/javascript")
  if (path.startsWith(HELD_ADAPTER)) {
    known.request = signal
    await known.go.promise
    delete known.request
  }
  return new Response("not yet", { status: 503 })
}

export async function answerTo(
  path: string,
  site: () => string,
  signal: AbortSignal,
): Promise<Response | undefined> {
  if (path === ASKED.module) return forAll("export default 1", "text/javascript")
  if (path === ASKED.data) return forAll("1", "application/json")
  if (path.startsWith(LATE_ADAPTER)) return lateAdapter(path, signal)
  return path === GUARDED_RUNNER ? guardedRunner(site()) : undefined
}
