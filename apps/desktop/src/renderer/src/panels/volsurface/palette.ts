import type { Look } from '@shared/looks'
import { IV_RAMP } from '@shared/options'
import { lookBox } from '../../look'

type Rgb = readonly [number, number, number]

/** What the volatility views draw with, beside the colours of the grids. Only `--pick` marks the selection. */
export interface VolPalette {
  font: Record<'text' | 'bold' | 'title', string>
  /** low to high IV, in even steps of lightness */
  ramp: readonly Rgb[]
  grid: string
  // lines of data, from the main one to the least
  bone: string
  mid: string
  faint: string
  dim: string
  bar: string
  whisker: string
  whiskerDim: string
  compared: readonly [string, string, string]
  /** the day of the next earnings, over the cells of the heatmap and through a chart */
  earnings: string
  earningsFaint: string
  tick: string
  column: string
  columnHover: string
  /** the hovered point's label */
  plate: string
  plateInk: string
  /** around a mark, so that it reads on every tone */
  halo: string
  spot: string
  /** ground of a cell without a live quote, under its hatch */
  unquoted: string
  /** a thin layer over the ground */
  veil: (alpha: number) => string
  // the box the 3D surface stands in
  floor: string
  back: string
  side: string
  wallGrid: string
  floorGrid: string
  wallLine: string
  middle: string
  edge: string
  // 0..1, for the 3D surface itself
  dark: Rgb
  gap: Rgb
  rim: Rgb
  ribBare: Rgb
  ribCompared: Rgb
}

const fonts = (family: string, size = 10.5, title = 10, bold = 600) => ({
  text: `400 ${size}px ${family}`,
  bold: `${bold} ${size}px ${family}`,
  title: `500 ${title}px ${family}`
})
const veil = (rgb: string, strength = 1) => (a: number) => `rgba(${rgb}, ${a * strength})`
const SYSTEM = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif"

const graphite: VolPalette = {
  font: fonts(SYSTEM),
  ramp: IV_RAMP,
  grid: '#1e1e1e',
  bone: '#d8d3c8',
  mid: '#a09b92',
  faint: '#77736c',
  dim: '#6f6c67',
  bar: '#8c877e',
  whisker: '#8d8a84',
  whiskerDim: '#4d4b48',
  compared: ['#d8d3c8', '#9a958c', '#77736c'],
  earnings: '#b5b0a6',
  earningsFaint: '#8f8b83',
  tick: '#1d1d1d',
  column: '#1b1b1b',
  columnHover: '#4a4a4a',
  plate: '#f0f0f0',
  plateInk: '#111111',
  halo: '#0d0d0d',
  spot: '#f2eee5',
  unquoted: '#151515',
  veil: veil('255, 255, 255'),
  floor: '#0d0d0d',
  back: '#141414',
  side: '#121212',
  wallGrid: '#232323',
  floorGrid: '#222222',
  wallLine: '#1f1f1f',
  middle: '#353535',
  edge: '#3f3f3f',
  dark: [0.055, 0.055, 0.055],
  gap: [0.085, 0.085, 0.085],
  rim: [0.055, 0.055, 0.055],
  ribBare: [0.4, 0.39, 0.37],
  ribCompared: [0.93, 0.92, 0.89]
}

export const palettes: Record<Look, VolPalette> = {
  graphite,
  // cold blue to white on black: the yellow selection and red and green stay free
  workstation: {
    ...graphite,
    font: fonts("Tahoma, Verdana, 'DejaVu Sans', sans-serif", 11, 11, 700),
    ramp: [
      [17, 36, 92],
      [27, 73, 148],
      [44, 116, 190],
      [86, 162, 214],
      [148, 206, 232],
      [226, 244, 250]
    ],
    grid: '#2b2e32',
    bone: '#ffffff',
    mid: '#5fd0e8',
    faint: '#9aa0a6',
    dim: '#8f959b',
    bar: '#4c84c4',
    whisker: '#a4aab0',
    whiskerDim: '#5f656b',
    compared: ['#ffffff', '#5fd0e8', '#ff9c5a'],
    earnings: '#ffffff',
    earningsFaint: '#9aa0a6',
    tick: '#2b2e32',
    column: '#24272a',
    columnHover: '#6b7177',
    plate: '#ffffff',
    plateInk: '#000000',
    halo: '#000000',
    spot: '#ffffff',
    unquoted: '#0c0e11',
    veil: veil('190, 205, 225', 1.3),
    floor: '#08090b',
    back: '#101317',
    side: '#0c0f12',
    wallGrid: '#2f343a',
    floorGrid: '#2b3036',
    wallLine: '#262a30',
    middle: '#565d65',
    edge: '#7b828a',
    dark: [0, 0.02, 0.06],
    gap: [0.04, 0.05, 0.08],
    rim: [0, 0, 0],
    ribBare: [0.5, 0.55, 0.6],
    ribCompared: [1, 1, 1]
  },
  terminal: {
    ...graphite,
    font: fonts("Menlo, 'SF Mono', 'DejaVu Sans Mono', monospace", 10.5, 10.5, 700),
    ramp: [
      [46, 30, 0],
      [94, 62, 0],
      [146, 97, 0],
      [200, 134, 0],
      [250, 180, 40],
      [255, 232, 178]
    ],
    grid: '#231900',
    bone: '#ffd98c',
    mid: '#d08f00',
    faint: '#a87400',
    dim: '#a87400',
    bar: '#9a6a00',
    whisker: '#a87400',
    whiskerDim: '#5c4000',
    compared: ['#ffe8b8', '#d08f00', '#a87400'],
    earnings: '#ffd98c',
    earningsFaint: '#d08f00',
    tick: '#231900',
    column: '#1e1500',
    columnHover: '#6b4a00',
    plate: '#ffe8b8',
    plateInk: '#000000',
    halo: '#000000',
    spot: '#ffffff',
    unquoted: '#0d0900',
    veil: veil('255, 176, 0', 1.8),
    floor: '#050300',
    back: '#0b0800',
    side: '#080600',
    wallGrid: '#2c2000',
    floorGrid: '#281c00',
    wallLine: '#221800',
    middle: '#5c4000',
    edge: '#7a5500',
    dark: [0.03, 0.02, 0],
    gap: [0.06, 0.04, 0],
    rim: [0, 0, 0],
    ribBare: [0.45, 0.31, 0],
    ribCompared: [1, 0.93, 0.76]
  },
  // more ink for more volatility, as in print
  daylight: {
    ...graphite,
    font: fonts(SYSTEM, 11, 11),
    ramp: [
      [222, 233, 244],
      [178, 204, 230],
      [124, 168, 212],
      [72, 128, 188],
      [32, 86, 152],
      [10, 44, 98]
    ],
    grid: '#e6eaee',
    bone: '#14171a',
    mid: '#3b78b8',
    faint: '#6b7683',
    dim: '#66717d',
    bar: '#8fb0d2',
    whisker: '#7d8996',
    whiskerDim: '#b4bdc6',
    compared: ['#14171a', '#3b78b8', '#7a5a00'],
    earnings: '#14171a',
    earningsFaint: '#66717d',
    tick: '#e6eaee',
    column: '#edf0f3',
    columnHover: '#aab4be',
    plate: '#2b3640',
    plateInk: '#ffffff',
    halo: '#ffffff',
    spot: '#14171a',
    unquoted: '#f7f9fa',
    veil: veil('30, 50, 75', 1.5),
    floor: '#eef1f4',
    back: '#f8fafb',
    side: '#f3f6f8',
    wallGrid: '#dbe1e6',
    floorGrid: '#d6dde3',
    wallLine: '#e2e7eb',
    middle: '#a3aeb9',
    edge: '#8b97a3',
    dark: [0.06, 0.16, 0.3],
    gap: [0.95, 0.965, 0.975],
    rim: [1, 1, 1],
    ribBare: [0.5, 0.56, 0.62],
    ribCompared: [0.08, 0.09, 0.1]
  }
}

export const palette = () => palettes[lookBox.get()]
