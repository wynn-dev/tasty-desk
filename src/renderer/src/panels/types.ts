import type { LinkColor } from '@shared/types'

export interface BaseParams {
  kind: string
  link: LinkColor
}

export interface PanelProps<P extends BaseParams = BaseParams> {
  params: P
  update: (p: Partial<P>) => void
  setTitle: (t: string) => void
}
