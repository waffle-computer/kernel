;(globalThis as unknown as { lab: unknown }).lab = async (arg: { budget?: number; only?: string[] }) => {
  const out: Record<string, unknown> = { isolated: crossOriginIsolated }
  for (const kind of arg.only ?? ["tmpfs", "diskfs-memory", "diskfs-opfs"]) {
    out[`1 engine, ${kind}`] = await new Promise((resolve) => {
      const w = new Worker("/engine-worker.js", { type: "module" })
      const end = (value: unknown): void => {
        clearTimeout(late)
        w.terminate()
        resolve(value)
      }
      const late = setTimeout(() => end({ error: "took more than 40 s" }), 40_000)
      w.onerror = (e) => end({ error: e.message })
      w.onmessage = (e: MessageEvent<{ ok?: unknown; error?: string }>) => end(e.data.ok ?? { error: e.data.error?.slice(0, 900) })
      w.postMessage({ kind, budget: arg.budget ?? 7000 })
    })
  }
  return out
}
