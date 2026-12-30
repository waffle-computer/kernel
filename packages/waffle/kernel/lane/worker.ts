/// <reference lib="webworker" />
import { receive } from "./receive.ts"

// WebKit can crash the whole page when it ends a Worker that has a message waiting and has never read this name.
globalThis.TypeError = TypeError
onmessage = receive
