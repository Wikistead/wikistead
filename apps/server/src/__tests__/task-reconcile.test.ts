// Restoring an old revision must not undo current task progress.
import { describe, it, expect } from 'vitest'
import { reconcileTaskChecks } from '../routes/pages.js'

describe('reconcileTaskChecks', () => {
  it('keeps current checkbox states when the tasks are unchanged', () => {
    // both are done in current and undone in target, with different prose
    const current = '# Now\n\n- [x] buy milk\n- [x] call bob\n'
    const target = '# Old title\n\nsome older intro\n\n- [ ] buy milk\n- [ ] call bob\n'
    // the restored body has the old prose with current progress
    expect(reconcileTaskChecks(current, target)).toBe('# Old title\n\nsome older intro\n\n- [x] buy milk\n- [x] call bob\n')
  })

  it('applies states by position', () => {
    const current = '- [ ] a\n- [x] b\n- [ ] c\n'
    const target = '- [x] a\n- [x] b\n- [x] c\n'
    expect(reconcileTaskChecks(current, target)).toBe('- [ ] a\n- [x] b\n- [ ] c\n')
  })

  it('keeps the target states when a task was removed', () => {
    const current = '- [x] a\n- [x] b\n' // "c" is gone now
    const target = '- [ ] a\n- [ ] b\n- [ ] c\n'
    expect(reconcileTaskChecks(current, target)).toBe(target) // target returned unchanged
  })

  it('keeps the target states when tasks were reordered', () => {
    const current = '- [x] b\n- [ ] a\n'
    const target = '- [ ] a\n- [ ] b\n'
    expect(reconcileTaskChecks(current, target)).toBe(target)
  })

  it('keeps the target states when a task was renamed or added', () => {
    const current = '- [x] buy milk\n- [x] call bob\n'
    const target = '- [ ] buy milk\n- [ ] call barbara\n'
    expect(reconcileTaskChecks(current, target)).toBe(target)
  })

  it('returns the target unchanged when there are no tasks', () => {
    expect(reconcileTaskChecks('# a\n\ntext', '# b\n\nother')).toBe('# b\n\nother')
  })

  it('keeps list markers and indentation and writes x in lowercase', () => {
    const current = '1. [X] first\n   - [ ] nested\n'
    const target = '1. [ ] first\n   - [x] nested\n'
    // current: first done (X), nested undone, applied to the target
    expect(reconcileTaskChecks(current, target)).toBe('1. [x] first\n   - [ ] nested\n')
  })
})
