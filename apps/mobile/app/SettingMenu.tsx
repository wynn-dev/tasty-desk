import { Menu } from 'one/ui'
import { haptic } from '../lib/haptics'
import { pt } from '../lib/textScale'
import { Sign } from './Sign'

interface Props<T extends string | number> {
  label: string
  value: T
  choices: readonly T[]
  describe: (value: T) => string
  change: (value: T) => void
  testID?: string
}

export function SettingMenu<T extends string | number>({ label, value, choices, describe, change, testID }: Props<T>) {
  return (
    <Menu.Root>
      <Menu.Trigger
        className="btn btnGhost"
        style={{ minHeight: 44, padding: 0, gap: 4, fontSize: pt(17), fontWeight: 400 }}
        aria-label={`${label}, ${describe(value)}`}
        data-testid={testID}
      >
        <span>{describe(value)}</span>
        <Sign name="chevron.up.chevron.down" size={11} tone="muted" />
      </Menu.Trigger>
      <Menu.Popup>
        <Menu.RadioGroup value={String(value)} onValueChange={(id: string) => {
          const next = choices.find((v) => String(v) === id)
          if (next === undefined || next === value) return
          haptic.select()
          change(next)
        }}>
          {choices.map((v) => <Menu.RadioItem key={v} value={String(v)}>{describe(v)}</Menu.RadioItem>)}
        </Menu.RadioGroup>
      </Menu.Popup>
    </Menu.Root>
  )
}
