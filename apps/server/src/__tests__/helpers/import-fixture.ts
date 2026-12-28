// The sample exports under fixtures/ as the ZIP a person would upload.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { zipSync } from 'fflate'

export function zipFixture(name: 'obsidian-vault' | 'notion-export'): Uint8Array {
  const root = join(import.meta.dirname, '../fixtures', name)
  const files: Record<string, Uint8Array> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) walk(path)
      else files[relative(root, path)] = new Uint8Array(readFileSync(path))
    }
  }
  walk(root)
  return zipSync(files)
}
