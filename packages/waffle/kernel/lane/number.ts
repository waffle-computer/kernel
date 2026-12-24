import { MAX_WORKERS } from "../core.ts"

/** The number of the Worker that answers all lanes. The others count from 0 up. */
export const LANES = MAX_WORKERS - 1
