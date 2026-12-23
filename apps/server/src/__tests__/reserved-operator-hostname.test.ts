// The operator console hostname label is a reserved slug, so no workspace can be served under the
// name operators sign in at.
import { describe, it, expect } from 'vitest'
import { isValidSlug } from '../auth/provisioning.js'

describe('operator hostname labels as workspace slugs', () => {
  it('refuses each reserved operator label', () => {
    for (const label of ['ops', 'operator', 'origin']) expect(isValidSlug(label), label).toBe(false)
  })
  it('accepts a slug that only contains one', () => {
    for (const slug of ['ops-team', 'operators', 'devops', 'my-operator']) expect(isValidSlug(slug), slug).toBe(true)
  })
})
