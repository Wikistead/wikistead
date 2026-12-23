// The crypto @wikistead/extensions' package verification is handed: sha-256 and
// ed25519 from node:crypto, with the keys the operator trusts.
import { createHash, verify, type KeyObject } from 'node:crypto'
import type { PackageCrypto } from '@wikistead/extensions'

export function nodePackageCrypto(keys: ReadonlyMap<string, KeyObject>): PackageCrypto {
  return {
    sha256Hex: (data) => createHash('sha256').update(data, 'utf8').digest('hex'),
    verify: (keyId, signatureB64, message) => {
      const key = keys.get(keyId)
      if (!key) return false
      try {
        return verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(signatureB64, 'base64'))
      } catch {
        return false
      }
    },
  }
}
