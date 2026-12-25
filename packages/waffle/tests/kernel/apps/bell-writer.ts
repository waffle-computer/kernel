/** Plays a program behind a lane that never stops to write into the bell, for `lane-harm.test.ts`. */
onmessage = ({ data }: MessageEvent<Int32Array>) => {
  for (;;) data.fill(0)
}
