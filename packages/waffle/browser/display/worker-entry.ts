/**
 * @browserEntry
 * The display service as an app builds it. The runtime starts `service-worker.ts` itself, and Vite
 * builds one file only once, however it is loaded. With a file of its own, an app can inline this
 * entry as one self-contained Worker while the runtime's keeps its GPU replay in a lazy chunk.
 */
import "./service-worker.js"
