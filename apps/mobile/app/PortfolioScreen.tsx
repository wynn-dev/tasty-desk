// The Portfolio tab: the account's figures over its positions or orders, with
// the followed symbol's chart beside them where there is room. The navigation
// bar has the accounts and Settings.
import { Stack, useRouter } from 'one'
import { account } from '../lib/data'
import { tail } from '../lib/orderFlow'
import { selectAccount } from '../lib/orders'
import { useStore } from '../lib/store'
import { AccountLine, AccountScreen } from './Account'
import { Desk } from './Desk'

export function PortfolioScreen() {
  const router = useRouter()
  const a = useStore(account)
  const list = a?.accounts ?? []
  return (
    <>
      <Stack.Screen
        options={{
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
      <Desk
        tab="portfolio"
        own={
          <>
            <div className="row headLine">
              <AccountLine />
            </div>
            <AccountScreen />
          </>
        }
      />
    </>
  )
}
