// Fields used from the validated @ikijs/format 0.18.0 output.
interface Binding {
  parameter: string
  parameterY?: string
}

interface IkiNode {
  id: string
  texture?: { index: number }
  bindings?: Binding[]
  warps?: Binding[]
  warp2d?: Binding
  warps2d?: Binding[]
  occlusion?: Binding
}

export function parseIkiModel(input: unknown): {
  textures?: { source: string }[]
  parts: IkiNode[]
  deformers?: IkiNode[]
  parameters: { id: string, name?: string, min: number, max: number, default: number }[]
}
