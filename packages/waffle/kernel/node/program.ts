/** What a thread that runs programs loads: the same as a page's Worker, and folders of the computer. */
import { type MessagePort, workerData } from "node:worker_threads"
import { bind } from "../worker/start/join.ts"
import { workerWith } from "../worker/receive.ts"
import { receiveFrom } from "./folder/for-threads.ts"
import { inThread } from "./folder/install.ts"
import type { ThreadSetup } from "./messages.ts"

const { own, receive } = workerWith(bind)
const { folder } = workerData as ThreadSetup
own.elsewhere = inThread(() => receiveFrom(folder as MessagePort))
onmessage = receive
