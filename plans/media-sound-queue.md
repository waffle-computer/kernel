# Hold sound chunks in the media service

An idea for a simpler limit on decoded sound. Nothing is broken today.

## Why

A sound decoder may have `MEDIA_LIMITS.maxNativeAudioBytes` open, which is 17 chunks of 2 MiB. The
service gives every accepted chunk to the browser at once, so the limit has to hold everything that
up to ten chunks and the outputs of the ones before can give. That sum depends on how many chunks
each browser decodes at the same time, and a new codec or browser can break it. Past the limit the
decoder ends with `ENOSPC`, although the program did nothing wrong.

If the service held accepted chunks itself, slow programs would only slow their decoder down. The
limit could be much smaller, and the number of chunks at work would be the service's own choice.

## The change

The service keeps accepted sound chunks and gives the browser the next one only while the decoder's
open sound is under a threshold. These conditions belong to it:

- **One bound for each chunk stays.** The chunk that is given at the threshold can still give as much
  as one chunk can, so `soundDecoderConfig` keeps checking headers.
- **A decoder that gives nothing for its first packet still gets the next one.** Some decoders keep
  a packet back. Waiting for an output before giving the next chunk would stop them for ever, so the
  threshold looks at open sound only.
- **`FLUSH` gives the held chunks first,** and is answered after the browser's own flush. It must
  also finish when the program holds sound over the threshold and reads only after the answer, so
  decide what such a flush does before writing it.
- **`RESET` drops the held chunks,** and so do closing and a failed decoder.
- **Video stays as it is.** Its limit counts frames, and a decoder that reorders needs more input
  while the program holds a frame.

Held chunks take memory, which has to be counted. The refusal with `EAGAIN` and `CODEC_READY` must
count them as chunks that wait.

An output can come after its chunk has left the browser's queue. Measure in all browsers how many
chunks can be given before the first output is counted: that number times the bound for one chunk,
plus the threshold, is the new limit.

## Done when

- `maxNativeAudioBytes` is lower, and the tests in `tests/media-sound-limit.test.ts` pass with it.
- A program that never reads keeps its decoder, with open sound under the new limit.
- Tests cover a decoder without output for its first packet, a flush and a reset with held chunks.
