/**
 * @browserEntry
 * AudioWorklet module registering the single shared Waffle mixer processor.
 */
import { AUDIO_WORKLET_PROCESSOR_NAME, type AudioWorkletReply } from "./protocol.js"
import { WaffleAudioMixerEngine } from "./mixer-engine.js"

interface WorkletPortLike {
  onmessage: ((event: { readonly data: unknown }) => void) | null
  postMessage(message: AudioWorkletReply): void
}

interface AudioWorkletProcessorBase {
  readonly port: WorkletPortLike
  process(
    inputs: readonly (readonly Float32Array[])[],
    outputs: readonly (readonly Float32Array[])[],
  ): boolean
}

interface AudioWorkletProcessorCtor {
  new (): AudioWorkletProcessorBase
}

interface AudioWorkletGlobalLike {
  readonly AudioWorkletProcessor?: AudioWorkletProcessorCtor
  readonly registerProcessor?: (name: string, processorCtor: AudioWorkletProcessorCtor) => void
}

function registerMixerWorklet(): void {
  const scope = globalThis as AudioWorkletGlobalLike
  const BaseProcessor = scope.AudioWorkletProcessor
  const register = scope.registerProcessor
  if (typeof BaseProcessor !== "function" || typeof register !== "function") return

  class WaffleAudioMixerProcessor extends BaseProcessor {
    private readonly engine: WaffleAudioMixerEngine

    constructor() {
      super()
      this.engine = new WaffleAudioMixerEngine((message) => {
        this.port.postMessage(message)
      })
      this.port.onmessage = (event) => {
        this.engine.handleCommand(event.data)
      }
    }

    override process(
      inputs: readonly (readonly Float32Array[])[],
      outputs: readonly (readonly Float32Array[])[],
    ): boolean {
      return this.engine.process(inputs, outputs)
    }
  }

  register(AUDIO_WORKLET_PROCESSOR_NAME, WaffleAudioMixerProcessor)
}

registerMixerWorklet()
