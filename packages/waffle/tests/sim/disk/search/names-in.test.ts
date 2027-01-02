import { expect, test } from "bun:test"
import { DentryField as D, InodeField as I } from "../../../../kernel/tables/store.ts"
import { namesIn } from "../../../kernel/audit/names.ts"
import type { Tables } from "../../../kernel/audit/tables.ts"

const ENTRIES = 4
const DENTRY: number = I.WORDS

test("names whose list goes round are looked at once", () => {
  const w = new Int32Array(DENTRY + ENTRIES * D.WORDS)
  const leadsTo = (from: number, to: number): void => {
    w[DENTRY + from * D.WORDS + D.NEXT] = to
  }
  const at = { dentry: DENTRY, dentries: ENTRIES } as Tables["at"]
  const names = (): readonly number[] => Array.from(namesIn({ w, at } as Tables, 0))
  w[I.FIRST] = 1
  leadsTo(1, 2)
  leadsTo(2, 2)
  expect(names()).toEqual([1, 2])
  leadsTo(2, 1)
  expect(names()).toEqual([1, 2])
})
