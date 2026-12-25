/** What `joinWorkspace` refuses at once. Bun has no Web Locks, so a name that is allowed gets as far as those. */
import { expect, test } from "bun:test"
import { joinWorkspace, shareTerminal } from "../../../../../kernel/page/api/tabs.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { StorageUnavailableError } from "../../../../../vfs/runtime-error.ts"

const options = { start: () => Promise.reject(new Error("not reached")) }
function refusal(workspace: unknown): unknown {
  try {
    joinWorkspace(workspace as string, options)
  } catch (error) {
    return error
  }
  return undefined
}
test.each([[""], [undefined], [null], [7]])("%p is no workspace", (workspace) => {
  const error = refusal(workspace)
  expect(error).toBeInstanceOf(VfsErrnoError)
  expect(error).toMatchObject({
    errno: Errno.EINVAL,
    message: expect.stringContaining("A workspace id is required to join its presence"),
  })
})
test("a workspace has a name that a volume can have", () => {
  expect(refusal("n".repeat(300))).toBeInstanceOf(VfsErrnoError)
})
test("a browser without Web Locks can't share a workspace", () => {
  const error = refusal("notes")
  expect(error).toBeInstanceOf(StorageUnavailableError)
  expect(error).toMatchObject({ message: expect.stringContaining("Web Locks API is required") })
})
test("sharing a terminal is not built yet", () => {
  expect(() => shareTerminal({} as never)).toThrow("shareTerminal is not built yet")
})
