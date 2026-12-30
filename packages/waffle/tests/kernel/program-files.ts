/** Verify a program handle in the store that the Worker is using. */
import type { ProgramFacts } from "../../kernel/worker/task/program-facts.ts"
import { type CombinedCalls, HandleField } from "./core.ts"

function inodeOf({ files }: CombinedCalls, handle: number) {
  return files.w[files.at.handle + handle * HandleField.WORDS + HandleField.INODE]
}

export function openedProgram(calls: CombinedCalls, answer: ProgramFacts | number): ProgramFacts {
  if (!answer || typeof answer === "number") throw new Error(`no program: ${answer}`)
  if (!(answer.handle > 0 && answer.row > 0) || inodeOf(calls, answer.handle) !== answer.row)
    throw new Error(`program handle ${answer.handle} does not hold inode ${answer.row}`)
  return answer
}

export function expectProgramClosed(calls: CombinedCalls, handle: number): void {
  if (inodeOf(calls, handle) !== 0) throw new Error(`program handle ${handle} is still open`)
}

/** A stepped replay starts in a new Worker instance. It has a table handle but no JavaScript start to retry. */
export function closePreparedProgram(calls: CombinedCalls, slot: number, handle: number): void {
  const { kernel, files } = calls
  const result = kernel.core ? kernel.core.forgetProgram(slot, handle) : files.close(handle)
  if (result !== 0 || inodeOf(calls, handle) !== 0)
    throw new Error(`closing program ${handle}: ${result}`)
}
