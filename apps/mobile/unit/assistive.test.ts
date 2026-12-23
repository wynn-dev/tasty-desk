import { describe, expect, it } from 'vitest'
import { gridMode } from '../lib/assistive'

describe('the dense tables', () => {
  it('are text rows while VoiceOver or Switch Control is on, so each bid and ask is a button', () => {
    expect(gridMode(true, 'canvas')).toBe('text')
    expect(gridMode(false, 'canvas')).toBe('canvas')
  })
  it('are what a test asks for', () => {
    expect(gridMode(true, 'canvas', 'canvas')).toBe('canvas')
    expect(gridMode(false, 'canvas', 'text')).toBe('text')
    expect(gridMode(true, 'canvas', 'auto')).toBe('text')
  })
})
