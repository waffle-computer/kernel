import { expect, test } from "bun:test"
import { PlayedSite } from "../played-site.ts"
import { grant, has, only } from "./played-terminal.ts"
import { CLEAR_BLACK, FINAL, FORMAT, FULL, Screen, Session } from "./screen.ts"

test.each([["joins late", false], ["falls behind", true]] as const)(
  "a view that %s restores both screens before redraw",
  async (_, attached) => {
    const site = new PlayedSite()
    try {
      const a = site.open("a")
      await a.leads()
      const session = new Session()
      const print = () => session.print(FULL(attached ? 1024 * 1024 : 64 * 1024))
      if (!attached) await print()
      grant(a, true, session.shared)
      const b = site.open("b", {terminalFormat: FORMAT})
      await b.follows(a)
      await has(b,1)
      const screen = new Screen()
      const reader = only(b).output.getReader()
      if (attached) {
        await screen.read(reader)
        await print()
      }
      await screen.read(reader)
      expect(screen.shown).toEqual(session.screen.shown)
      await session.print(CLEAR_BLACK)
      await screen.read(reader)
      expect(screen.shown.black).toBe(true)
      await session.print(FINAL)
      await screen.read(reader)
      expect(screen.shown).toEqual(session.screen.shown)
      expect(screen.shown).toMatchObject({saved:"ordinary",black:false,prompts:1})
    } finally {
      await site.end()
    }
  },
)
