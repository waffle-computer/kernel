/**
 * How slow the device is just now, so that a test doesn't take a slow one for a fault of the tab. A Worker of its own saves a few
 * bytes again and again. Its file never grows, so WebKit answers it also while the page is busy.
 */
const PAUSE_MS = 10
const SCRIPT = `
  const name = "beside-" + crypto.randomUUID(), some = new Uint8Array(4096)
  let isOver = false
  onmessage = () => (isOver = true)
  const root = await navigator.storage.getDirectory()
  const file = await (await root.getFileHandle(name, { create: true })).createSyncAccessHandle()
  let slowest = 0
  const save = () => {
    const from = performance.now()
    file.write(some, { at: 0 })
    file.flush()
    slowest = Math.max(slowest, performance.now() - from)
  }
  save()
  slowest = 0
  postMessage("ready")
  while (!isOver) {
    save()
    await new Promise((resolve) => setTimeout(resolve, ${PAUSE_MS}))
  }
  file.close()
  await root.removeEntry(name)
  postMessage(slowest)`

const answerOf = <T>(worker: Worker): Promise<T> =>
  new Promise((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<T>) => resolve(data)
    worker.onerror = ({ message }) => reject(new Error(`the Worker beside the tab: ${message}`))
  })

/** Call the answer to end it. That tells how many milliseconds the slowest save has taken. */
export async function watchDevice(): Promise<() => Promise<number>> {
  const url = URL.createObjectURL(new Blob([SCRIPT], { type: "text/javascript" }))
  const worker = new Worker(url, { type: "module" })
  await answerOf(worker)
  return async () => {
    const slowest = answerOf<number>(worker)
    worker.postMessage("end")
    try {
      return await slowest
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  }
}
