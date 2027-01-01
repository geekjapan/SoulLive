// An empty document can leave OBS displaying the previous texture. Give CEF a drawable mark when the
// first model is requested and leave several paint opportunities before its renderer can take over.
export function firstOutputPaint(): Promise<void> | undefined {
  const prime = document.getElementById?.('output-prime')
  if (!prime) return
  prime.hidden = false
  return new Promise<void>(resolve => {
    let frame: number
    let settle: ReturnType<typeof setTimeout> | undefined
    let frames = 0
    const finish = () => {
      cancelAnimationFrame(frame)
      clearTimeout(timeout)
      clearTimeout(settle)
      prime.remove()
      resolve()
    }
    // A hidden source may not get animation frames, but still needs to finish loading.
    const timeout = setTimeout(finish, 500)
    const paint = () => {
      if (++frames === 4) settle = setTimeout(finish, 50)
      else frame = requestAnimationFrame(paint)
    }
    frame = requestAnimationFrame(paint)
  })
}
