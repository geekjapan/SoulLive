// The last thing before the speakers, one for each utterance. It runs on the audio thread, so it closes on time even
// when the page itself hangs. Once closed it never opens again: an utterance that lost its permission does not go on.
registerProcessor('gate', class extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    this.until = processorOptions
    this.port.onmessage = ({ data }) => { this.until = data }
  }

  // Both clocks count. The audio clock stands still while the process is stopped, and the other one does not.
  process([input], [output]) {
    if (!this.until || this.closed || currentTime >= this.until.audio || Date.now() >= this.until.wall) {
      this.closed = true
      return false
    }
    input.forEach((samples, i) => output[i]?.set(samples))
    return true
  }
})
