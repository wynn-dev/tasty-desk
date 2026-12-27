// What fits on the plot at its size.

/** below this the plot stops being readable */
const PLOT = 200

/** The legend stays off a plot it would cover: only the crosshair shows it there. */
export const legendFits = (width: number, height: number) => height >= PLOT && width >= 260
