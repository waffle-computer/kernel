/// <reference lib="webworker" />
/** The kernel's own Worker, with terminals, sockets and events. */
import { addedTo } from "../../packages/waffle/kernel/core-install.ts"
import { ops, running } from "../../packages/waffle/kernel/worker/worker.ts"

export * from "../../packages/waffle/kernel/worker/worker.ts"

Object.assign(ops, { terminals: async () => addedTo(running().kernel).terminals !== undefined })
