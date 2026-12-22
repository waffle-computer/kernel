// What a SharedWorker may do. It answers on the port that connects, one fact at a time.
onconnect = ({ ports: [port] }) => {
  const say = async (name, work) => { try { port.postMessage({ [name]: `ok ${await work()}` }) } catch (e) { port.postMessage({ [name]: `${e.name}: ${e.message}` }) } }
  port.onmessage = ({ data }) => port.postMessage({ got: Object.prototype.toString.call(data?.memory) })
  port.onmessageerror = () => port.postMessage({ got: "messageerror" })
  port.postMessage({ isolated: String(self.crossOriginIsolated), sharedMemory: typeof SharedArrayBuffer })
  void say("worker", () => { new Worker("/facts-worker.js"); return "starts Workers" })
  void say("file", async () => {
    const f = await (await navigator.storage.getDirectory()).getFileHandle("from-shared", { create: true })
    if (!f.createSyncAccessHandle) return "no createSyncAccessHandle"
    ;(await f.createSyncAccessHandle()).close()
    return "opens files"
  })
}
