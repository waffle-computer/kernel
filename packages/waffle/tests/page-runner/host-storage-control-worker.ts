const params = new URL(self.location.href).searchParams
const channelName = params.get("channel")
const databaseName = params.get("db")
if (!channelName || !databaseName) throw new Error("Missing test observation channel or database")
const channel = new BroadcastChannel(channelName)
await new Promise<void>((resolve, reject) => {
  channel.postMessage({ name: databaseName, at: performance.timeOrigin + performance.now() })
  const request = indexedDB.open(databaseName, 1)
  request.onsuccess = () => {
    request.result.close()
    resolve()
  }
  request.onerror = () => reject(request.error)
})
await import("../../browser/fs-worker.js")

export {}
