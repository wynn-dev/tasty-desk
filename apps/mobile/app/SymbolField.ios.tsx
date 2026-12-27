import { SymbolField as NativeField } from '../native/DeskKeys/SymbolField.swift'
import type { SymbolFieldProps } from './SymbolField'

export function SymbolField({ autoFocus = false, onChange, onSubmit }: SymbolFieldProps) {
  return <NativeField style={{ height: 54, flexShrink: 0 }} autoFocus={autoFocus} onChange={onChange} onSubmit={onSubmit} />
}
