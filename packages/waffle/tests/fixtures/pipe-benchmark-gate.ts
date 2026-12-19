/** Every Worker must be ready before the supervisor opens the gate. */
export const PipeBenchmarkGate = { WORD: 0, CLOSED: 0, OPEN: 1 } as const
export const PipeBenchmarkSignal = { READY: "ready", DONE: "done" } as const
