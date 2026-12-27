/** What a thread that runs programs loads: the same as a page's Worker, and folders of the computer. */
import { type MessagePort, workerData } from "node:worker_threads"
import { addFeatures } from "../features.ts"
import { own, receive } from "../worker/script/receive.ts"
import { receiveFrom } from "./folder/for-threads.ts"
import { folderInThread } from "./folder/install.ts"
import { programsIn } from "./folder/programs.ts"
import type { ThreadSetup } from "./messages.ts"

const { folder } = workerData as ThreadSetup
addFeatures([folderInThread(() => receiveFrom(folder as MessagePort))])
own.elsewhere = programsIn
onmessage = receive
