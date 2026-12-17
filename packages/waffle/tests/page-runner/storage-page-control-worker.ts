import { listStorageTests, opfsStorageTests } from "../../testing/storage-browser.js"
import type { WorkerRequest } from "../../testing/page-runner/storage-worker.js"
declare const STORAGE_PAGE_LABEL: "wrong" | "missing"
globalThis.onmessage = (event: MessageEvent<WorkerRequest>) => {
  if (event.data.kind === "list") {
    globalThis.postMessage({ result: listStorageTests(opfsStorageTests("/fs-worker.js")) })
    return
  }
  globalThis.postMessage(STORAGE_PAGE_LABEL === "wrong" ? { result: "WRONG_WORKER_LABEL" } : {})
}
