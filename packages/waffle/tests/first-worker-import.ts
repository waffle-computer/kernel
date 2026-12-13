import {
  bootstrap,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
} from "../browser/worker.js"

export function failFirstWorkerImport(
  request: RuntimeWorkerRequest,
  postMessage: (message: RuntimeWorkerMessage) => void,
) {
  return bootstrap(
    request,
    {
      run() {
        throw new Error("must not execute")
      },
    },
    { crossOriginIsolated: true, postMessage },
    { loadProcessClient: () => Promise.reject(new Error("first worker-client import rejected")) },
  )
}
