import type { open } from 'one/test'

/** Press a button that sends, approves or confirms: it takes a press once it was on the screen for a second (lib/press.ts). */
export async function confirm(app: Awaited<ReturnType<typeof open>>, id: string): Promise<void> {
  await app.clock.advance(1200)
  await app.getByTestId(id).tap()
}
