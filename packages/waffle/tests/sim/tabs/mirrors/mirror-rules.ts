import {
  MIRROR_INPUT_BYTES,
  TERMINAL_RESET,
  ViewMessageKind,
  type LeaderMessage,
  type TerminalInfo,
  type ViewerMessage,
} from "../../../../vfs/ownership/view-protocol.ts"
import { ViewRevokeReason } from "../../../../vfs/ownership/view-revoke.ts"
import type { World } from "../../simulator.ts"
import type { Tab } from "../tab.ts"
import { GrantMode, type ReaderWatch } from "./desk-protocol.ts"
import { ScreenFault, type Screen } from "./tape.ts"
import { Copy, type TerminalModel } from "./terminal-model.ts"

export const MirrorRule = {
  /** A view hears what it may use first, and nothing after its end. */
  INIT_FIRST: "mirrors.init-comes-first",
  /** Each copy of a terminal starts with the recent output, then goes on live. */
  SCREEN_FIRST: "mirrors.screen-before-output",
  /** What a view shows is the terminal's output, with no part missing unless it was reset. */
  SAME_OUTPUT: "mirrors.shows-the-terminals-output",
  /** A view that fell behind is reset once, when it has read all it was sent. */
  ONE_RESET: "mirrors.one-reset-for-a-stall",
  /** A view holds no more unread output than its window. */
  WINDOW: "mirrors.output-within-its-credit",
  /** A terminal takes what those who may type now have typed, once and in order. */
  INPUT: "mirrors.input-only-under-the-present-grant",
  /** A view has no more input on its way than its window. */
  INPUT_WINDOW: "mirrors.input-within-its-window",
  /** Whoever typed last and is still there decides the size. */
  SIZE: "mirrors.last-to-type-sets-the-size",
  /** Views have the terminals the leading page grants, as it grants them. */
  GRANTS: "mirrors.views-match-the-grants",
  /** The leading page never takes the shipped client for one that breaks the protocol. */
  NO_REFUSAL: "mirrors.no-view-is-refused",
} as const

export const MirrorWitness = {
  RESET_AFTER_STALL: "mirrors.reset-after-the-credit-ran-out",
  FORMER_GRANT: "mirrors.input-arrived-under-a-former-grant",
  PARTIAL_INPUT: "mirrors.a-terminal-took-part-of-the-input",
} as const

const decoder = new TextDecoder()
const RESET_PREFIX = decoder.decode(TERMINAL_RESET)

/** One view, as the page that leads serves it. */
class ServedView {
  /** By the terminal's id in the leading page. */
  readonly copies = new Map<string, Copy>()
  /** The titles of the terminals it no longer wants. */
  readonly detached = new Set<string>()
  started = false
  /** The last input was for a copy it no longer had. */
  sentStaleInput = false

  constructor(readonly leader: Tab) {}

  current(term: string, gen: number): Copy | undefined {
    const copy = this.copies.get(term)
    return copy?.gen === gen ? copy : undefined
  }

  drop(term: string): void {
    const copy = this.copies.get(term)
    this.copies.delete(term)
    copy?.terminal.drop(copy)
  }

  end(): void {
    for (const term of Array.from(this.copies.keys())) this.drop(term)
  }
}

function modeOf(copy: Copy | undefined): GrantMode {
  if (!copy) return GrantMode.NONE
  return copy.writable ? GrantMode.WRITE : GrantMode.WATCH
}

/** Holds the views of all leading pages against what each of them was sent and granted. */
export class MirrorRules {
  readonly terminals = new Map<string, TerminalModel>()
  private readonly views = new Map<string, ServedView>()

  constructor(private readonly world: World) {}

  private check(rule: string, holds: boolean, cause: string, detail: string): void {
    this.world.always(rule, holds, cause, detail)
  }

  private checkFault(fault: ScreenFault | undefined, detail: string): void {
    const isReset = fault === ScreenFault.NEEDLESS_RESET
    this.check(MirrorRule.SAME_OUTPUT, !fault || isReset, fault ?? "", detail)
    this.check(MirrorRule.ONE_RESET, !isReset, fault ?? "", detail)
  }

  /** The leading page `tab` sends `message` to the view on `channel`. */
  sends(tab: Tab, channel: string, message: LeaderMessage): void {
    const key = `${tab.page.name} ${channel}`
    const detail = `${message.kind} from ${key}`
    const view = this.views.get(key) ?? new ServedView(tab)
    this.views.set(key, view)
    if (message.kind === ViewMessageKind.Revoked) return this.revokes(view, message.reason, detail)
    const isInit = message.kind === ViewMessageKind.Init
    const cause = "a view heard something else before what it may use"
    this.check(MirrorRule.INIT_FIRST, isInit !== view.started, cause, detail)
    switch (message.kind) {
      case ViewMessageKind.Init:
        view.started = true
        for (const info of message.terminals) this.adds(view, info, detail)
        return
      case ViewMessageKind.TerminalAdded:
        return this.adds(view, message.terminal, detail)
      case ViewMessageKind.TerminalRemoved:
        return view.drop(message.term)
      case ViewMessageKind.Reset:
        return this.resets(view.copies.get(message.term), decoder.decode(message.snapshot), detail)
      case ViewMessageKind.Output:
        return this.outputs(view.copies.get(message.term), decoder.decode(message.bytes), detail)
      case ViewMessageKind.InputAck:
        return this.acknowledges(view.copies.get(message.term), message.bytes, detail)
      case ViewMessageKind.State:
        return
    }
  }

  private revokes(view: ServedView, reason: ViewRevokeReason, detail: string): void {
    const isRefused = reason === ViewRevokeReason.Protocol
    const cause = "the leading page refused a view of the shipped client"
    // Input that arrives for a copy the view lost may not count against it.
    const rule = view.sentStaleInput ? MirrorRule.INPUT : MirrorRule.NO_REFUSAL
    this.check(rule, !isRefused, cause, detail)
    view.end()
  }

  private adds(view: ServedView, { id, gen, title, writable }: TerminalInfo, detail: string): void {
    const terminal = this.terminals.get(title)
    const isRight = terminal !== undefined && writable === (terminal.mode === GrantMode.WRITE)
    const cause = "a view got a terminal otherwise than granted"
    this.check(MirrorRule.GRANTS, isRight && terminal.mode !== GrantMode.NONE, cause, detail)
    if (!terminal) return
    view.detached.delete(title)
    view.copies.set(id, new Copy(terminal, gen, writable))
  }

  private resets(copy: Copy | undefined, snapshot: string, detail: string): void {
    if (!copy) return this.unknownCopy(detail)
    if (copy.screen.started) {
      const cause = "a view was reset before it had read what it was sent"
      this.check(MirrorRule.ONE_RESET, copy.outstanding === 0, cause, detail)
      if (copy.drainedAt === this.world.now) this.world.sometimes(MirrorWitness.RESET_AFTER_STALL)
    }
    copy.drainedAt = undefined
    this.checkFault(copy.screen.reset(snapshot), detail)
    this.spends(copy, snapshot.length, detail)
  }

  private outputs(copy: Copy | undefined, text: string, detail: string): void {
    if (!copy) return this.unknownCopy(detail)
    const cause = "a view got live output before its first screen"
    this.check(MirrorRule.SCREEN_FIRST, copy.screen.started, cause, detail)
    this.checkFault(copy.screen.output(text), detail)
    this.spends(copy, text.length, detail)
  }

  private unknownCopy(detail: string): void {
    this.check(MirrorRule.INIT_FIRST, false, "a view heard of a terminal it does not have", detail)
  }

  private spends(copy: Copy, bytes: number, detail: string): void {
    copy.outstanding += bytes
    const { window } = copy.terminal.tape
    const cause = "a view was sent more than its window"
    const facts = `${detail}: ${copy.outstanding} of ${window}`
    this.check(MirrorRule.WINDOW, copy.outstanding <= window, cause, facts)
  }

  private acknowledges(copy: Copy | undefined, bytes: number, detail: string): void {
    if (!copy) return this.unknownCopy(detail)
    copy.unacknowledged -= bytes
    const cause = "input was acknowledged that no view had sent"
    this.check(MirrorRule.INPUT, copy.unacknowledged >= 0, cause, detail)
  }

  /** The leading page `tab` hears `message` from the view on `channel`. */
  hears(tab: Tab, channel: string, message: ViewerMessage): void {
    const view = this.views.get(`${tab.page.name} ${channel}`)
    if (!view || message.kind === ViewMessageKind.Ready) return
    if (!("term" in message)) return view.end()
    const copy = view.current(message.term, message.gen)
    const isInput = message.kind === ViewMessageKind.Input
    view.sentStaleInput = isInput && !copy
    if (!copy) {
      if (isInput) this.world.sometimes(MirrorWitness.FORMER_GRANT)
      return
    }
    switch (message.kind) {
      case ViewMessageKind.Input:
        return this.arrives(copy, decoder.decode(message.bytes), channel)
      case ViewMessageKind.Resize:
        return copy.terminal.resizes(copy, `${message.cols}x${message.rows}`)
      case ViewMessageKind.Credit:
        return this.returns(copy, message.bytes)
      case ViewMessageKind.Detach:
        view.detached.add(copy.terminal.title)
        return view.drop(message.term)
    }
  }

  private arrives(copy: Copy, text: string, detail: string): void {
    copy.unacknowledged += text.length
    const cause = "a view sent more input than its window"
    this.check(
      MirrorRule.INPUT_WINDOW,
      copy.unacknowledged <= MIRROR_INPUT_BYTES,
      cause,
      `${copy.unacknowledged} bytes on ${detail}`,
    )
    copy.terminal.arrives(copy, text)
  }

  private returns(copy: Copy, bytes: number): void {
    copy.outstanding -= bytes
    if (copy.outstanding === 0 && !copy.screen.isCurrent) copy.drainedAt = this.world.now
  }

  /** The leading page `tab` is done with the view on `channel`. */
  closes(tab: Tab, channel: string): void {
    const key = `${tab.page.name} ${channel}`
    this.views.get(key)?.end()
    this.views.delete(key)
  }

  accepted(title: string, text: string, isLocal: boolean): void {
    const terminal = this.terminals.get(title)!
    if (isLocal) return terminal.takesLocal()
    const { problem, isPart } = terminal.takes(text)
    this.check(MirrorRule.INPUT, !problem, problem ?? "", `${title} took ${text.slice(0, 40)}`)
    if (isPart) this.world.sometimes(MirrorWitness.PARTIAL_INPUT)
  }

  /** What a follower's reader of `terminal` gets. */
  reader(terminal: TerminalModel, screen: Screen, reader: string): Pick<ReaderWatch, "read"> {
    const detail = `${terminal.title} in ${reader}`
    const read = (text: string) => {
      const isReset = text.startsWith(RESET_PREFIX)
      const cause = "a reader got live output before its first screen"
      this.check(MirrorRule.SCREEN_FIRST, isReset || screen.started, cause, detail)
      const fault = isReset ? screen.reset(text.slice(RESET_PREFIX.length)) : screen.output(text)
      this.checkFault(fault, detail)
    }
    return { read }
  }

  /** What has to hold between two events, whatever happened. */
  look(): void {
    for (const terminal of this.terminals.values()) {
      const { size, dueSize, title } = terminal
      const cause = "a terminal has the size of someone who did not type last"
      const detail = `${title} is ${size ?? "as it was"}, not ${dueSize ?? "as it was"}`
      this.check(MirrorRule.SIZE, size === dueSize, cause, detail)
    }
    for (const view of this.views.values()) if (view.started) this.lookAt(view)
  }

  private lookAt(view: ServedView): void {
    const copies = Array.from(view.copies.values())
    for (const terminal of this.terminals.values()) {
      if (terminal.owner !== view.leader || terminal.isClosed) continue
      const copy = copies.find((each) => each.terminal === terminal)
      const has = modeOf(copy)
      const isRight = has === terminal.mode || (!copy && view.detached.has(terminal.title))
      const detail = `${terminal.title} is granted for ${terminal.mode}, and a view has ${has}`
      this.check(MirrorRule.GRANTS, isRight, "a view does not have what is granted", detail)
    }
  }
}
