import { expect } from "bun:test"
import type { PageFiles } from "../../../kernel/page/page-files.ts"
import { handlesOf } from "../audit/handles.ts"

/** A close must release both the page's descriptor and the store handle behind it. */
export function closePageFile(files: PageFiles, handle: number): void {
  const isOpen = () => handlesOf(files).some((entry) => entry.handle === handle)
  expect(isOpen()).toBe(true)
  if (files.inRust) expect(files.inRust.descriptorOf(handle)).toBeDefined()
  expect(files.close(handle)).toBe(0)
  expect(files.inRust?.descriptorOf(handle)).toBeUndefined()
  expect(isOpen()).toBe(false)
}
