/**
 * @browserEntry
 * Standalone entry for the dedicated WebCodecs media service Worker.
 */
import { ensureMediaServiceWorker } from "./service-worker.js"

ensureMediaServiceWorker()
