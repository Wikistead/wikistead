import { describe, it, expect } from 'vitest'
import { REMAPPABLE_COMMANDS } from '../settings-catalog.js'
import { validateKeybindings } from '../routes/account.js'

describe('rebinding the display-mode cycle', () => {
  it('the catalog lists it', () => {
    expect(REMAPPABLE_COMMANDS).toContain('editor.cycleDisplayMode')
  })

  it('accepts a new key for it, alone or with other commands', () => {
    expect(() => validateKeybindings({ 'editor.cycleDisplayMode': 'Ctrl-Alt-d' })).not.toThrow()
    expect(() => validateKeybindings({ 'editor.toggleVim': 'Ctrl-Alt-v', 'editor.cycleDisplayMode': 'Ctrl-Alt-e', 'search.focus': 'Mod-k' })).not.toThrow()
  })

  it('rejects reserved and already used keys', () => {
    expect(() => validateKeybindings({ 'editor.cycleDisplayMode': 'Mod-w' })).toThrow(/reserved key/)
    expect(() => validateKeybindings({ 'editor.cycleDisplayMode': 'Ctrl-Alt-v', 'editor.toggleVim': 'Ctrl-Alt-v' })).toThrow(/duplicate key/)
    expect(() => validateKeybindings({ 'editor.cycleDisplayMode': '  ' })).toThrow(/empty key/)
    expect(() => validateKeybindings({ 'editor.unknown': 'F2' })).toThrow(/unknown command/)
  })
})
