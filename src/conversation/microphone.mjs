/**
 * Runs in the control page before anything else. The microphone is a stream that the page plays samples into, so no
 * device is opened.
 */
export function microphone() {
  navigator.mediaDevices.getUserMedia = async () => {
    const context = new AudioContext()
    const target = context.createMediaStreamDestination()
    // A device sends samples all the time, also while nobody speaks.
    const quiet = new ConstantSourceNode(context, { offset: 0 })
    quiet.connect(target)
    quiet.start()
    window.speak = (samples, rate) => new Promise(resolve => {
      const buffer = context.createBuffer(1, samples.length, rate)
      buffer.copyToChannel(Float32Array.from(samples), 0)
      const source = new AudioBufferSourceNode(context, { buffer })
      source.connect(target)
      source.onended = resolve
      source.start()
    })
    window.unplug = () => target.stream.getAudioTracks()[0].dispatchEvent(new Event('ended'))
    return target.stream
  }
}
