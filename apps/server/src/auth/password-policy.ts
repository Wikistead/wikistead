// Password policy: length only, since composition rules push users to predictable patterns. The
// maximum bounds scrypt input on unauthenticated endpoints. Run checkPasswordBlocklist afterwards.
export const PASSWORD_MIN_LENGTH = 12
export const PASSWORD_MAX_LENGTH = 1024

export function validatePasswordPolicy(password: unknown): password is string {
  if (typeof password !== 'string') return false
  // Count code points so emoji and CJK are not miscounted.
  const length = [...password].length
  return length >= PASSWORD_MIN_LENGTH && length <= PASSWORD_MAX_LENGTH
}
