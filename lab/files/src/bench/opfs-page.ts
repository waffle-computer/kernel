;(globalThis as unknown as { lab: unknown }).lab = (arg: { share: string; budget?: number }) =>
  new Promise((resolve) => {
    let partial: object = {}
    const w = new Worker("/opfs-worker.js", { type: "module" })
    const end = (more: object): void => {
      clearTimeout(late)
      w.terminate()
      resolve({ isolated: crossOriginIsolated, ...partial, ...more })
    }
    const late = setTimeout(() => end({ cutShort: true }), 75_000)
    w.onerror = (e) => end({ error: e.message })
    w.onmessage = (e: MessageEvent<{ ok?: object; partial?: object; error?: string }>) => {
      if (e.data.partial) partial = e.data.partial
      if (e.data.error) end({ error: e.data.error })
      if (e.data.ok) end(e.data.ok)
    }
    w.postMessage({ share: arg.share, budget: arg.budget ?? 25_000 })
  })
