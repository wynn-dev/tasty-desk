import { iOS } from 'one/ios'
import type { ReactNode } from 'react'
import { haptic } from '../lib/haptics'
import { useTextScale } from '../lib/textScale'
import { SettingSwitch, type SwitchProps } from './SettingSwitch'
import { useDark } from './theme'

// A 44 pt row grows with wrapped labels and Dynamic Type.
export const formRow = { minHeight: 32, listRowInsets: { edges: 'vertical', length: 6 } } as const

export function SettingsForm({ children, testID }: { children: ReactNode; testID: string }) {
  const dark = useDark()
  // The form already clears the navigation and tab bars. Only the floating
  // symbol bar (48 pt and its 12 pt gap) needs a scroll content margin.
  return (
    <iOS.Form
      style={{ flex: 1 }}
      testID={testID}
      colorScheme={dark ? 'dark' : 'light'}
      tint={dark ? '#e8a93a' : '#8f5e07'}
      swiftStyle={{
        contentMarginsWithEdgesAndLengthAndPlacement: { edges: 'bottom', length: 60, placement: 'scrollContent' },
        scrollEdgeEffectStyle: { edges: 'vertical', style: 'soft' }
      }}
    >
      {children}
    </iOS.Form>
  )
}

export function Value({ label, value, testID }: { label: string; value: string; testID?: string }) {
  const large = useTextScale() > 1.3
  const dark = useDark()
  if (!large) return <iOS.LabeledContent swiftStyle={formRow} label={label} value={value} testID={testID} />
  return (
    <iOS.VStack swiftStyle={formRow} alignment="leading" spacing={4} testID={testID}>
      <iOS.Text text={label} />
      <iOS.Text text={value} swiftStyle={{ foregroundStyle: dark ? '#ababaf' : '#66666a' }} />
    </iOS.VStack>
  )
}

// Keep the switch’s accessibility frame on the control at the trailing edge.
export function ToggleRow({ testID, ...props }: SwitchProps) {
  return (
    <iOS.HStack swiftStyle={formRow}>
      <iOS.Text text={props.label} swiftStyle={{ accessibilityHiddenWithBool: true }} />
      <iOS.Spacer />
      <iOS.Slot width={64} height={44}>
        <div style={{ width: 64, height: 44 }}>
          <SettingSwitch {...props} testID={testID} />
        </div>
      </iOS.Slot>
    </iOS.HStack>
  )
}

interface PickerProps<T extends string | number> {
  label: string
  value: T
  choices: readonly T[]
  describe: (value: T) => string
  change: (value: T) => void
  testID?: string
}

export function PickerRow<T extends string | number>({ label, value, choices, describe, change, testID }: PickerProps<T>) {
  return (
    <iOS.Picker label={label} selection={String(value)} testID={testID} swiftStyle={{ ...formRow, pickerStyle: 'menu' }}
      onSelectionChange={(id) => {
        const next = choices.find((v) => String(v) === id)
        if (next === undefined || next === value) return
        haptic.select()
        change(next)
      }}>
      {choices.map((v) => <iOS.Text key={v} text={describe(v)} swiftStyle={{ tag: String(v) }} />)}
    </iOS.Picker>
  )
}
