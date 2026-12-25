/**
 * Colors and type. Defaults match the Tasty Desk tokens (src/renderer/src/styles.css):
 * neutral graphite, one amber accent, green/red for direction only.
 */
export interface ChartTheme {
  background: string
  /** Pane separators and axis borders. */
  line: string
  grid: string
  text: string
  textStrong: string
  textFaint: string
  up: string
  down: string
  upDim: string
  downDim: string
  accent: string
  crosshair: string
  labelBackground: string
  labelText: string
  sessionShade: string
  volumeUp: string
  volumeDown: string
  /** Line series and baseline series positive fill. */
  line1: string
  areaTop: string
  areaBottom: string
  /** Drawing defaults. */
  drawing: string
  drawingFill: string
  selection: string
  /** Long/short position tool zones. */
  profitFill: string
  lossFill: string
  alert: string
  /** Indicator color cycle (no blue). */
  palette: readonly string[]
  fontFamily: string
  fontSize: number
  /** Buying and selling on orders; without them, `up` and `down`. */
  buy?: string
  sell?: string
  /** One colour for the last price, its line and its tag; without it, the direction of the bar. */
  lastPrice?: string
  /** Dashes of the grid; solid without them. */
  gridDash?: readonly number[]
  /** The level of a baseline series. */
  baseline?: string
}

export const darkTheme: ChartTheme = {
  background: '#0a0a0a',
  line: '#262626',
  grid: 'rgba(255,255,255,0.045)',
  text: '#8a8a8a',
  textStrong: '#e4e4e4',
  textFaint: '#5c5c5c',
  up: '#26b67c',
  down: '#f0444f',
  upDim: 'rgba(38,182,124,0.35)',
  downDim: 'rgba(240,68,79,0.35)',
  accent: '#e0a336',
  crosshair: 'rgba(255,255,255,0.32)',
  labelBackground: '#2a2a2a',
  labelText: '#e4e4e4',
  sessionShade: 'rgba(255,255,255,0.028)',
  volumeUp: 'rgba(38,182,124,0.30)',
  volumeDown: 'rgba(240,68,79,0.30)',
  line1: '#d8d8d8',
  areaTop: 'rgba(216,216,216,0.22)',
  areaBottom: 'rgba(216,216,216,0.0)',
  drawing: '#c8c8c8',
  drawingFill: 'rgba(200,200,200,0.08)',
  selection: '#e0a336',
  profitFill: 'rgba(38,182,124,0.16)',
  lossFill: 'rgba(240,68,79,0.16)',
  alert: '#e0a336',
  palette: ['#e0a336', '#d8d8d8', '#c47a4a', '#a8a35a', '#b48aa8', '#8f8f8f', '#d9b98a', '#7fa38a'],
  fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif",
  fontSize: 11
}

export const lightTheme: ChartTheme = {
  ...darkTheme,
  background: '#ffffff',
  line: '#e2e2e2',
  grid: 'rgba(0,0,0,0.05)',
  text: '#6a6a6a',
  textStrong: '#161616',
  textFaint: '#a0a0a0',
  crosshair: 'rgba(0,0,0,0.35)',
  labelBackground: '#3a3a3a',
  labelText: '#ffffff',
  sessionShade: 'rgba(0,0,0,0.03)',
  line1: '#2a2a2a',
  areaTop: 'rgba(40,40,40,0.18)',
  areaBottom: 'rgba(40,40,40,0)',
  drawing: '#3a3a3a',
  drawingFill: 'rgba(0,0,0,0.06)',
  palette: ['#c4861d', '#3a3a3a', '#b0602c', '#7d7a2e', '#8a5a80', '#777777', '#a07c4a', '#4f7a5c']
}
