import { iOS } from 'one/ios'
import type { SwitchProps } from './SettingSwitch'

export function SettingSwitch({ label, on, disabled, testID, change }: SwitchProps) {
  return (
    <iOS.Toggle
      label={label}
      testID={testID}
      isOn={on}
      onIsOnChange={change}
      swiftStyle={{ labelsHidden: true, disabled, height: 44 }}
      style={{ width: 64, height: 44 }}
    />
  )
}
