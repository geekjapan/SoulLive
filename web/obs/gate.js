// The last thing before the speakers, one for each utterance. It runs on the audio thread, so it closes on time even
// when the page itself hangs. Once closed it never opens again: an utterance that lost its permission does not go on.
// state is what the page and this thread share: [0] is set to close it, [1] gets the block after which it was silent.
registerProcessor('gate', class extends AudioWorkletProcessor {
  constructor({ processorOptions: { state, until } }) {
    super()
    this.state = state
    this.until = until
    this.cut = false
    this.port.onmessage = ({ data }) => {
      if (!data) {
        this.cut = true
        this.until = null
      } else if (!this.cut && !this.closed) {
        this.until = data
      }
    }
  }

  // Both clocks count. The audio clock stands still while the process is stopped, and the other one does not.
  process([input], [output]) {
    if (!this.closed && (this.cut || !this.until || Atomics.load(this.state, 0) || currentTime >= this.until.audio || Date.now() >= this.until.wall)) {
      this.closed = true
      const block = currentFrame / 128 + 1
      Atomics.store(this.state, 1, block)
      // A page that may not share memory learns it this way, as soon as its own script pauses.
      this.port.postMessage(block)
    }
    if (this.closed) return false
    input.forEach((samples, i) => output[i]?.set(samples))
    return true
  }
})
// Counts the blocks that this thread has made, for a page whose script does not pause and so sees no clock move.
registerProcessor('clock', class extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    this.state = processorOptions
  }
  process() {
    Atomics.store(this.state, 0, currentFrame / 128 + 1)
    return true
  }
})
