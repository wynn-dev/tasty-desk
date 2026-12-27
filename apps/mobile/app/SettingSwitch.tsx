export interface SwitchProps {
  label: string
  on: boolean
  disabled?: boolean
  testID?: string
  change: (on: boolean) => void
}

export function SettingSwitch({ label, on, disabled, testID, change }: SwitchProps) {
  return (
    <button type="button" className="btn" role="switch" aria-label={label} aria-checked={on} disabled={disabled} data-testid={testID} onClick={() => change(!on)}>
      {on ? 'On' : 'Off'}
    </button>
  )
}
