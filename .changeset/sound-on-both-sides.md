---
"@waffle-os/runtime": patch
---

- A sound stream with one channel plays on both sides instead of only on the left. Streams with four and 5.1 channels are mixed to stereo as Web Audio does, so the center of a 5.1 stream can be heard. A mono microphone fills both channels of a stereo recording, and a stereo microphone is averaged into a mono recording.
- After the microphone is unplugged, `read` and `wait` return `ENODEV` instead of silence, and the next recording asks the browser for a microphone again.
