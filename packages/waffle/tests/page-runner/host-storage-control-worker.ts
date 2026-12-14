import "../../browser/fs-worker.js"

if (self.location.hash !== "#opfs-io") {
  const params = new URL(self.location.href).searchParams
  const channelName = params.get("channel")
  const databaseName = params.get("db")
  if (!channelName || !databaseName) throw new Error("Missing test observation channel or database")
  const channel = new BroadcastChannel(channelName)
  const at = performance.timeOrigin + performance.now()
  const request = indexedDB.open(databaseName, 1)
  request.onsuccess = () => {
    request.result.close()
    channel.postMessage({ name: databaseName, at })
    channel.close()
  }
}
