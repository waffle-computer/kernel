;(globalThis as unknown as { lab: unknown }).lab = (arg: unknown) =>
  new Promise((resolve, reject) => {
    const w = new Worker("/sab-worker.js", { type: "module" })
    w.onerror = (e) => reject(new Error(e.message))
    w.onmessage = (e: MessageEvent<{ ok?: object; error?: string }>) => {
      w.terminate()
      if (e.data.error) reject(new Error(e.data.error))
      else resolve({ isolated: crossOriginIsolated, ...e.data.ok })
    }
    w.postMessage(arg)
  })
