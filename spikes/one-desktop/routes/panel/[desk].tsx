import { useParams } from 'one'
import { Desk } from '../../components/Desk'

/** A panel popped out of a desk into its own window. Closing it docks the panels back into window 1. */
export default function PanelWindow() {
  const { desk } = useParams<{ desk: string }>()
  return <Desk deskId={desk ?? ''} home="w1" />
}
