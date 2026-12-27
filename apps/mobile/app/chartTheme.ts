// The chart's colours, for each chart on the phone.
import { darkTheme, lightTheme } from '@tasty-desk/charts'

/** On the ground of every screen (app/theme.css); without a server nothing on it is green or red. */
const DARK = {
  ...darkTheme, background: '#0b0b0c', accent: '#e8a93a', alert: '#e8a93a', selection: '#e8a93a', buy: '#147a50', sell: '#c23541',
  text: '#9a9a9e', textStrong: '#f2f2f2', textFaint: '#66666b', grid: 'rgba(242,242,242,0.05)', sessionShade: 'rgba(255,255,255,0.014)', palette: ['#e8a93a', '#f2f2f2', ...darkTheme.palette.slice(2)]
}
const LIGHT = {
  ...lightTheme, accent: '#8f5e07', alert: '#8f5e07', selection: '#8f5e07', up: '#0f7f54', down: '#cc2834', buy: '#147a50', sell: '#c23541',
  text: '#66666a', textStrong: '#111111', textFaint: '#9a9a9e', grid: 'rgba(17,17,17,0.05)', sessionShade: 'rgba(0,0,0,0.018)', palette: ['#8f5e07', '#111111', ...lightTheme.palette.slice(2)]
}
const grey = <T extends typeof DARK>(t: T, body: string, tag: string): T => ({ ...t, up: body, down: body, buy: tag, sell: tag })
export const chartTheme = (dark: boolean, live: boolean) => {
  const t = dark ? DARK : LIGHT
  return live ? t : dark ? grey(t, '#7c7c80', '#4a4a4e') : grey(t, '#88888c', '#66666a')
}
