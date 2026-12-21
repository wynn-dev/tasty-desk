import { useParams } from 'one'
import { Desk } from '../../components/Desk'

export default function DeskWindow() {
  const { desk } = useParams<{ desk: string }>()
  return <Desk deskId={desk ?? 'w2'} />
}
