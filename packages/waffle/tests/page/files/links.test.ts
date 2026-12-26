/** Where `mkdirp` makes its folders when the path goes through links. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { codeOf, startWithLinks, stopAll } from "./start.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

afterEach(stopAll)

test("folders are made where the links lead", async () => {
  const { filesystem } = startWithLinks({ "/link": "a/b", "/relay": "a", "/nested": "relay/base" })
  await filesystem.mkdirp("/a/b")
  await filesystem.mkdirp("/a/base")
  await filesystem.mkdirp("/nested/new/deep")
  await filesystem.writeFile("/a/base/new/deep/file", "through two links")
  expect(await filesystem.readText("/nested/new/deep/file")).toBe("through two links")
  // The dots go up from where the link leads.
  await filesystem.mkdirp("/link/../fresh/leaf")
  await filesystem.writeFile("/a/fresh/leaf/file", "beside it")
  expect(await filesystem.readText("/link/../fresh/leaf/file")).toBe("beside it")
  expect(await filesystem.remove("/fresh")).toBe(false)
})
test("a link that leads nowhere gets no folder, and a file is none", async () => {
  const { filesystem } = startWithLinks({ "/last": "a/missing", "/file-link": "a/file" })
  await filesystem.mkdirp("/a")
  await filesystem.writeFile("/a/file", "kept")
  expect(await codeOf(filesystem.mkdirp("/last"))).toBe("ENOENT")
  expect(await codeOf(filesystem.mkdirp("/last/new"))).toBe("ENOENT")
  expect(await filesystem.remove("/a/missing")).toBe(false)
  expect(await codeOf(filesystem.mkdirp("/file-link/new"))).toBe("ENOTDIR")
  expect(await filesystem.readText("/a/file")).toBe("kept")
})
test("a file at the end of the path is no folder", async () => {
  const { filesystem } = startWithLinks({ "/file-link": "a/file" })
  await filesystem.mkdirp("/a")
  await filesystem.writeFile("/a/file", "kept")
  expect(await codeOf(filesystem.mkdirp("/a/file"))).toBe("EEXIST")
  expect(await codeOf(filesystem.mkdirp("/file-link"))).toBe("ENOTDIR")
})
