;(globalThis as unknown as { lab: unknown }).lab = () =>
  new Promise((resolve, reject) => {
    const w = new Worker("/opfs-worker.js", { type: "module" })
    w.onerror = (e) => reject(new Error(e.message))
    w.onmessage = (e: MessageEvent<{ ok?: unknown; error?: string }>) => {
      w.terminate()
      if (e.data.error) reject(new Error(e.data.error))
      else resolve({ isolated: crossOriginIsolated, ...(e.data.ok as object) })
    }
  })
