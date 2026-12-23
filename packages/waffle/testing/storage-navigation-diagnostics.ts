export type NavigationServerEvent =
  | { kind: "request"; method: string; path: string }
  | { kind: "response-constructed"; path: string; status: number }
  | { kind: "request-aborted"; path: string }
  | { kind: "server-error"; name: string }

/**
 * Any page that fetches this path clears its site's data, in every engine, with the site's pages
 * still open.
 */
export const CLEAR_SITE_DATA_PATH = "/clear-site-data"

export function storageNavigationResponse(
  request: Request,
  routes: Record<string, Blob | string>,
  observe: (event: NavigationServerEvent) => void,
): Response {
  const path = new URL(request.url).pathname
  const clears = path === CLEAR_SITE_DATA_PATH
  const body = clears ? "" : routes[path]
  emitNavigationEvent(observe, { kind: "request", method: request.method, path })
  const aborted = () => emitNavigationEvent(observe, { kind: "request-aborted", path })
  if (request.signal.aborted) aborted()
  else request.signal.addEventListener("abort", aborted, { once: true })
  let contentType: string
  if (typeof body !== "string" && body !== undefined && body.type) contentType = body.type
  else contentType = path.endsWith(".js") ? "text/javascript" : "text/html"
  const response = new Response(body ?? "Not found", {
    status: body === undefined ? 404 : 200,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "cache-control": "no-store",
      "content-type": contentType,
      ...(clears ? { "Clear-Site-Data": '"storage"' } : {}),
    },
  })
  emitNavigationEvent(observe, { kind: "response-constructed", path, status: response.status })
  return response
}

function emitNavigationEvent(
  observe: (event: NavigationServerEvent) => void,
  event: NavigationServerEvent,
): void {
  try {
    observe(event)
  } catch {}
}

const errorCategories = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
])

function navigationErrorCategory(error: unknown): string {
  if (!(error instanceof Error)) return "NonError"
  try {
    const category = error.name
    return errorCategories.has(category) ? category : "Error"
  } catch {
    return "Error"
  }
}

export function navigationServerError(error: unknown): NavigationServerEvent {
  return { kind: "server-error", name: navigationErrorCategory(error) }
}
