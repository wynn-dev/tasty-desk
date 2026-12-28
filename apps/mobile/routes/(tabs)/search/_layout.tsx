import { Stack } from 'one'
import { TabStack, useTitle } from '../../../app/header'
import { search, searchBar, searchLeft, searchShown } from '../../../lib/search'

const type = (query: string) => search.set((s) => ({ ...s, query }))

/**
 * The field belongs to the tab, not to its screen: a screen's own options go when another tab
 * is up, and a field put back on return loses the keyboard the system has just given it.
 */
const field = {
  ref: searchBar,
  placeholder: 'Symbol or company',
  placement: 'stacked' as const,
  allowToolbarIntegration: false,
  autoCapitalize: 'characters' as const,
  hideWhenScrolling: false,
  obscureBackground: false,
  // the title stays, so no row moves as the keyboard comes and goes
  hideNavigationBar: false,
  onChange: (e: { target: { value: string } }) => type(e.target.value),
  onCancelButtonPress: () => type(''),
  onSearchButtonPress: (e: { nativeEvent: { text: string } }) => search.set((s) => ({ query: e.nativeEvent.text, submit: s.submit + 1 }))
}

export default function SearchLayout() {
  return (
    <TabStack>
      <Stack.Screen
        name="index"
        options={{ ...useTitle('Search'), headerSearchBarOptions: field }}
        listeners={{
          // the tab starts the search itself (tabBarSearchAutoFocus), but on the first visit it is up before its field is
          transitionEnd: (e) => {
            if (!e.data.closing && !search.get().query) searchBar.current?.focus()
          },
          blur: searchLeft,
          focus: searchShown
        }}
      />
    </TabStack>
  )
}
