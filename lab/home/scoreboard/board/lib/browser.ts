/** What the runner needs from a browser, whether Playwright or Safari's WebDriver drives it. */
export const Engine = { CHROMIUM: "chromium", FIREFOX: "firefox", WEBKIT: "webkit", SAFARI: "safari" } as const
export type Engine = (typeof Engine)[keyof typeof Engine]
export type PlaywrightEngine = Exclude<Engine, "safari">

export const RemoteCall = { WAIT_PROMPT: "waitPrompt", SUITE: "suite" } as const
export type RemoteCall = (typeof RemoteCall)[keyof typeof RemoteCall]

export interface NetworkCount {
  requests: number
  wireBytes: number
  bodyBytes: number
  webSocketBytes: number
  /** Requests whose sizes the engine would not report. */
  unsized: number
}
export const EMPTY_NETWORK: Readonly<NetworkCount> = { requests: 0, wireBytes: 0, bodyBytes: 0, webSocketBytes: 0, unsized: 0 }

export interface BoardSession {
  readonly version: string
  readonly log: string[]
  /** Rejects if the page dies. Never resolves. */
  readonly crashed: Promise<never>
  goto(url: string): Promise<void>
  /** Press reload. Only Safari needs it: there, leaving a page keeps it alive in the back-forward cache. */
  reload?(): Promise<void>
  /** Make the terminal driver available in every page this session opens. */
  installRemote(script: string): Promise<void>
  remote<T>(call: RemoteCall, args: readonly unknown[]): Promise<T>
  screenshot(): Promise<Uint8Array>
  /** Playwright profiles only: OPFS bytes in the profile directory. */
  opfsOnDisk?(): number
  resetNetwork(): void
  /** undefined when the engine gives no request sizes. */
  network(): Promise<NetworkCount | undefined>
  close(): Promise<void>
}
export type OpenSession = (engine: Engine) => Promise<BoardSession>
