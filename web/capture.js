// Runs on the audio thread of the control page and hands the microphone's samples to talk.ts.
registerProcessor('capture', class extends AudioWorkletProcessor {
  process([input]) {
    if (input[0]?.length) this.port.postMessage(input[0].slice())
    return true
  }
})
