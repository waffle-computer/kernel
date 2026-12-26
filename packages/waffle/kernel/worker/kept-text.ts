/** The last of what a Worker has said about its programs, for whoever asks later. They can make it say more without end. */

/** In characters. An older text goes first. */
const MOST = 1 << 16

export class KeptText {
  private kept = ""
  add(text: string): void {
    this.kept = (this.kept + text).slice(-MOST)
  }
  toString(): string {
    return this.kept
  }
}
