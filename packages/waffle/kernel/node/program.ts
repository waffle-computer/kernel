/** What a thread that runs programs loads: the same as a page's Worker, and folders of the computer. */
import { type MessagePort, workerData } from "node:worker_threads"
import { addFeatures } from "../features.ts"
import { bind } from "../worker/join.ts"
import { workerWith } from "../worker/receive.ts"
import { receiveFrom } from "./folder/for-threads.ts"
import { folderInThread, inThread } from "./folder/install.ts"
import type { ThreadSetup } from "./messages.ts"

const { own, receive } = workerWith(bind)
const { folder } = workerData as ThreadSetup
const find = () => receiveFrom(folder as MessagePort)
addFeatures([folderInThread(find)])
own.elsewhere = inThread(find)
onmessage = receive
