import { exists, until } from './app'

type App = Parameters<typeof exists>[0]

/** Add a symbol from the lists' header, which makes it the one every screen follows. */
export async function pickSymbol(app: App, symbol: string): Promise<void> {
  await until(app, exists(app, 'page-lists'), 'the lists')
  // off until the server's lists are here
  const add = app.getByRole('button', { name: 'Add symbol' })
  await until(app, async () => (await add.count()) > 0, 'a list to add to')
  await add.tap()
  await until(app, exists(app, 'search-input'), 'search sheet')
  await app.getByTestId('search-input').fill(symbol)
  await until(app, exists(app, `search-result-${symbol}`), `${symbol} suggestion`)
  await app.getByTestId(`search-result-${symbol}`).tap()
  await until(app, async () => (await app.getByTestId('symbol-strip').text()).startsWith(symbol), `${symbol} selected`)
  await app.clock.advance(1000)
}
