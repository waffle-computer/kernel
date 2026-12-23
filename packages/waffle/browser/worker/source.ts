/** A module worker URL or a factory that returns a fresh worker on every call. */
export type WorkerSource = string | URL | (() => Worker)

function hasDomWorker(): boolean {
  return typeof globalThis.Worker === "function"
}

/** Starts `source`: a factory runs as given; a URL needs the host's DOM `Worker`. */
export function createModuleWorker(source: WorkerSource): Worker {
  if (typeof source === "function") return source()
  if (!hasDomWorker())
    throw new TypeError(
      `This host has no DOM Worker to start ${String(source)}: pass a Worker factory`,
    )
  return new Worker(source, { type: "module" })
}

/** The runtime's service Workers, by their `workers` option key. */
export const RuntimeService = Object.freeze({
  Display: "display",
  Media: "media",
} as const)
export type RuntimeService = (typeof RuntimeService)[keyof typeof RuntimeService]

/**
 * Each service's browser default: its own entry, written as `new Worker(new URL(...))` so a
 * bundler emits it as JavaScript. One function per service, so every default use shares it.
 */
const browserDefaults: Readonly<Record<RuntimeService, () => Worker>> = {
  display: () =>
    new Worker(new URL("../display/service-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-display",
    }),
  media: () =>
    new Worker(new URL("../media/service-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-media",
    }),
}

/**
 * The source a page starts `service` from: the embedder's, else the browser default. A host with
 * no DOM `Worker`, such as Node, has no default, and these services run only in a browser.
 */
export function serviceWorkerSource(
  service: RuntimeService,
  source: WorkerSource | undefined,
): WorkerSource {
  if (source !== undefined) return source
  if (hasDomWorker()) return browserDefaults[service]
  throw new TypeError(
    `This host has no DOM Worker to start the ${service} service: the ${service} service is browser-only, so pass workers.${service} as a Worker factory`,
  )
}
