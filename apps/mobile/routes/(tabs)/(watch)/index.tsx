import { useRouter, useScreen } from 'one'
import { useEffect } from 'react'
import { Page } from '../../../app/Page'
import { Watchlist } from '../../../app/Watchlist'

export default function Watch() {
  const router = useRouter()
  const { split } = useScreen()
  const beside = !!split && !split.collapsed
  // beside the list there is always a chart
  useEffect(() => {
    if (beside) router.navigate('/chart')
  }, [beside])
  return (
    <Page testID="watch-page">
      <Watchlist onOpen={() => router.navigate('/chart')} />
    </Page>
  )
}
