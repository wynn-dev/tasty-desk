// The Portfolio tab: the account's figures over its positions or orders, with
// the followed symbol's chart beside them where there is room. The navigation
// bar has the accounts and Settings.
import { useRouter } from 'one'
import { useState } from 'react'
import { account } from '../lib/data'
import { tail } from '../lib/orderFlow'
import { selectAccount } from '../lib/orders'
import { titleRoom } from '../lib/portfolio'
import { useStore } from '../lib/store'
import { useTextScale } from '../lib/textScale'
import { AccountScreen, AccountTitle } from './Account'
import { Desk } from './Desk'
import { BarItems } from './header'
import { useWindowShape } from './reserve'

export function PortfolioScreen() {
  const router = useRouter()
  const a = useStore(account)
  const list = a?.accounts ?? []
  const shape = useWindowShape()
  const room = titleRoom(shape, list.length > 1, useTextScale())
  const [details, setDetails] = useState(false)
  return (
    <>
      <BarItems
        options={{
          // Keep the stack's title for VoiceOver and the return from Settings.
          headerTitle: room ? () => <AccountTitle room={room} onDetails={setDetails} /> : room === 0 ? '' : undefined,
          unstable_headerRightItems: () => [
            ...(list.length > 1
              ? [
                  {
                    type: 'menu' as const,
                    label: 'Account',
                    identifier: 'accounts',
                    icon: { type: 'sfSymbol' as const, name: 'person.crop.circle' as const },
                    menu: {
                      title: 'Account',
                      items: list.map((x) => ({ type: 'action' as const, label: `${x.nickname || 'Account'} ${tail(x.accountNumber)}`, state: x.accountNumber === a?.accountNumber ? ('on' as const) : ('off' as const), onClick: () => selectAccount(x.accountNumber) }))
                    }
                  }
                ]
              : []),
            { type: 'button', label: 'Settings', identifier: 'open-settings', icon: { type: 'sfSymbol', name: 'gearshape' }, onClick: () => router.push('/portfolio/settings') }
          ]
        }}
      />
      <Desk tab="portfolio" own={<AccountScreen inBar={!!room} details={details} onDetails={setDetails} />} />
    </>
  )
}
