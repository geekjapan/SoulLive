import type { TrackingFrame } from './index.js'

/** Fields used from MediaPipe Tasks Vision FaceLandmarkerResult in single-face mode. */
export interface MediaPipeFaceResult {
  faceLandmarks: readonly (readonly unknown[])[]
  faceBlendshapes: readonly { categories: readonly { categoryName: string, score: number }[] }[]
  facialTransformationMatrixes: readonly { rows: number, columns: number, data: readonly number[] }[]
}

export function fromMediaPipe(
  sessionId: string, atMs: number, result: MediaPipeFaceResult
): TrackingFrame | undefined {
  if (!result.faceLandmarks[0]?.length) return undefined

  const channels: Record<string, number> = {}
  for (const { categoryName, score } of result.faceBlendshapes[0]?.categories ?? []) {
    if ((categoryName === 'eyeBlinkLeft' || categoryName === 'eyeBlinkRight' || categoryName === 'jawOpen')
        && Number.isFinite(score) && score >= 0 && score <= 1) {
      channels[categoryName] = score
    }
  }

  const matrix = result.facialTransformationMatrixes[0]
  if (matrix?.rows === 4 && matrix.columns === 4 && matrix.data.length === 16 && matrix.data.every(Number.isFinite)) {
    // Column-major rotation, using YXZ order. The angles are in degrees.
    const m = matrix.data
    const horizontal = Math.hypot(m[8]!, m[10]!)
    const scale = Math.hypot(horizontal, m[9]!)
    const degrees = 180 / Math.PI
    if (scale > 0) {
      channels.pitch = Math.atan2(-m[9]!, horizontal) * degrees
      if (horizontal > scale * 1e-6) {
        channels.yaw = Math.atan2(m[8]!, m[10]!) * degrees
        channels.roll = Math.atan2(m[1]!, m[5]!) * degrees
      } else {
        channels.yaw = Math.atan2(-m[2]!, m[0]!) * degrees
        channels.roll = 0
      }
    }
  }

  if (Object.keys(channels).length === 0) return undefined
  return { sessionId, atMs, channels }
}
