/// <reference lib="webworker" />
import { bind } from "./start/join.ts"
import { workerWith } from "./receive.ts"

// WebKit can crash the whole page when it ends a Worker that has a message waiting and has never read this name.
globalThis.TypeError = TypeError
onmessage = workerWith(bind).receive
