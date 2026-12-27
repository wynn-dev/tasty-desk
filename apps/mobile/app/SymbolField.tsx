export interface SymbolFieldProps {
  autoFocus?: boolean
  onChange: (text: string) => void
  onSubmit: (text: string) => void
}

export function SymbolField({ autoFocus, onChange, onSubmit }: SymbolFieldProps) {
  return <input type="search" autoFocus={autoFocus} data-testid="search-input" placeholder="Symbol or company"
    onChange={e => onChange(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') onSubmit(e.currentTarget.value) }} />
}
