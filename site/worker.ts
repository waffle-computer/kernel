// Serves the Waffle site at the apex and answers every other waffleos.dev name.
//
// The `*.waffleos.dev/*` route is the zone's least specific one. A subdomain with its own app
// (`bun.waffleos.dev/*`, the `*-pv.waffleos.dev/*` previews) owns a more specific route in that
// app's Wrangler config, which wins, so only names nobody serves reach this Worker. They get the
// site's 404 page with a 404 status.

import { SITE_HOME } from "./src/home"

const APEX = new URL(SITE_HOME).hostname
const NOT_FOUND = 404
const NOT_MODIFIED = 304
const pageAsset = /^\/_astro\/[\w.-]+\.(?:css|woff2)$/

interface Env {
  readonly ASSETS: { fetch(request: Request | URL | string): Promise<Response> }
}

async function unknownHost(request: Request, env: Env): Promise<Response> {
  // A cache hit may carry no Content-Type. Check the path before trusting a 304.
  const { pathname } = new URL(request.url)
  if (pathname === "/favicon.svg" || pageAsset.test(pathname)) {
    const asset = await env.ASSETS.fetch(request)
    const html = asset.headers.get("content-type")?.startsWith("text/html")
    if (!html && (asset.ok || asset.status === NOT_MODIFIED)) return asset
    await asset.body?.cancel()
  }
  const page = await env.ASSETS.fetch(new URL("/404", request.url))
  return new Response(page.body, { status: NOT_FOUND, headers: page.headers })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const host = new URL(request.url).hostname
    const response =
      host === APEX ? await env.ASSETS.fetch(request) : await unknownHost(request, env)
    if (request.method !== "HEAD" || !response.body) return response
    await response.body.cancel()
    return new Response(null, response)
  },
}
