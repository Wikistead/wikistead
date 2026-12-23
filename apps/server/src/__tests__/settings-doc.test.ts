import { describe, it, expect } from 'vitest'
import { KEYMAP_MODES, DISPLAY_MODE_PREFS, REMAPPABLE_COMMANDS, RESERVED_KEYS, renderAccountSettingsMarkdown } from '../settings-catalog.js'

describe('account settings doc', () => {
  it('renders deterministically with every option, command and reserved key', () => {
    const a = renderAccountSettingsMarkdown()
    expect(a).toBe(renderAccountSettingsMarkdown())
    for (const v of [...KEYMAP_MODES, ...DISPLAY_MODE_PREFS, ...REMAPPABLE_COMMANDS, ...RESERVED_KEYS]) {
      expect(a).toContain(`\`${v}\``)
    }
    expect(a).toContain('AUTO-GENERATED')
  })
})
