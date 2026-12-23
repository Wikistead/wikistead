// Locates `infra/openfga/model.fga` both in the deployed image and in the repository. Unlike
// `migrations-dir.ts` there is no env override: operators may ship their own SQL, but the
// authorization model must be the one in the image.
import { resolve } from 'node:path'

/** The places `model.fga` can be, in the order they win. Never influenced by `process.env`. */
export function modelDslPathCandidates(moduleDir: string): string[] {
  return [
    // Deployed image: /app/model.fga, with the code under /app/dist.
    resolve(moduleDir, '..', 'model.fga'),
    // Repository: apps/server/{src,dist} → repo root → infra/openfga/model.fga.
    resolve(moduleDir, '..', '..', '..', 'infra', 'openfga', 'model.fga'),
  ]
}

export type ModelDslPathChoice =
  | { kind: 'found'; path: string }
  | { kind: 'none'; candidates: string[] }

/** The first existing candidate, or `none` with the paths checked so the boot error can name them. */
export function chooseModelDslPath(moduleDir: string, exists: (path: string) => boolean): ModelDslPathChoice {
  const candidates = modelDslPathCandidates(moduleDir)
  for (const candidate of candidates) if (exists(candidate)) return { kind: 'found', path: candidate }
  return { kind: 'none', candidates }
}
