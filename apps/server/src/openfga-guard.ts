/**
 * Refuse to start in production unless OpenFGA uses a persistent datastore: the in-memory engine
 * loses every tuple on restart. The deploy must pass `OPENFGA_DATASTORE_ENGINE` to the API process.
 */
export function assertProductionFgaPersistent(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const engine = (env.OPENFGA_DATASTORE_ENGINE ?? 'memory').toLowerCase();
  if (engine !== 'postgres') {
    throw new Error(
      'FATAL: OpenFGA in-memory datastore is forbidden in production. Authorization tuples ' +
        'would be lost on restart, collapsing all access control. Set ' +
        'OPENFGA_DATASTORE_ENGINE=postgres for the OpenFGA service and pass it to the API. ' +
        `Got OPENFGA_DATASTORE_ENGINE="${engine}".`,
    );
  }
}

// The server finds (or creates) its OpenFGA store and reconciles the model to the DSL in the image,
// so neither OPENFGA_STORE_ID nor OPENFGA_MODEL_ID is required.
//
// The model is read back only on the boot that wrote it. If the read-back fails the boot refuses;
// only one replica can be the writer, so a restart re-resolves unless the store is really broken.
const RECOVERY =
  'Recover: for dev, re-run `pnpm --filter @wikistead/server fga:bootstrap` and update ' +
  'OPENFGA_STORE_ID / OPENFGA_MODEL_ID in .env (or `pnpm dev:setup` — WARNING: wipes dev FGA ' +
  'tuples). For the test stacks run `pnpm setup:server-test` / `pnpm setup:e2e` (their suite ' +
  'commands also self-heal).';

export async function resolveFgaForBoot(
  env: NodeJS.ProcessEnv,
  sql: import('postgres').Sql,
  opts: { tries?: number; delayMs?: number; log?: (line: string) => void } = {},
): Promise<void> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const { existsSync } = await import('node:fs');
  const { readFile } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { chooseModelDslPath } = await import('./openfga-model-path.js');
  const { OpenFgaClient } = await import('@openfga/sdk');
  const {
    resolveStoreBindingLocked,
    reconcileModel,
    DUMMY_STORE_ID,
  } = await import('./openfga-resolve.js');
  const { supplyResolvedFga } = await import('@wikistead/authz');

  // Resolve the DSL first so a missing file fails before any network call.
  const choice = chooseModelDslPath(dirname(fileURLToPath(import.meta.url)), existsSync);
  if (choice.kind === 'none') {
    throw new Error(
      `FATAL: infra/openfga/model.fga is not present at either place this guard looks: ` +
        `${choice.candidates.join(', ')}. ${RECOVERY}`,
    );
  }
  const dsl = await readFile(choice.path, 'utf8');

  const apiUrl = env.OPENFGA_API_URL ?? 'http://localhost:8080';
  const anonymous = new OpenFgaClient({ apiUrl, storeId: DUMMY_STORE_ID });
  const binding = await resolveStoreBindingLocked(sql, anonymous, env.OPENFGA_STORE_ID);

  if (binding.kind === 'wait-for-migration') {
    throw new Error(
      'FATAL: this database has not been migrated far enough to have the OpenFGA store-binding ' +
        'witness — run the migrate job first. ' + RECOVERY,
    );
  }
  if (binding.kind === 'refuse') {
    throw new Error(`FATAL: ${binding.message}. ${RECOVERY}`);
  }

  const fga = new OpenFgaClient({ apiUrl, storeId: binding.storeId });
  const reconciled = await reconcileModel(fga, binding.storeId, dsl, env.OPENFGA_MODEL_ID);

  const skip = env.WIKISTEAD_SKIP_FGA_MODEL_GUARD === '1';
  if (reconciled.wrote && !skip) {
    const tries = opts.tries ?? 5;
    const delayMs = opts.delayMs ?? 1000;
    let readBack: unknown;
    let lastErr: unknown;
    for (let i = 0; i < tries; i++) {
      try {
        const { authorization_model } = await fga.readAuthorizationModel({ authorizationModelId: reconciled.modelId });
        readBack = authorization_model;
        break;
      } catch (e) {
        lastErr = e;
        if (i < tries - 1) await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    if (!readBack) {
      throw new Error(
        `FATAL: this boot wrote model ${reconciled.modelId} to store ${binding.storeId} and could ` +
          `not read it back — the write may not have taken effect. Last error: ${lastErr}. ` +
          RECOVERY,
      );
    }
  }

  supplyResolvedFga(fga, reconciled.modelId);

  // Log what this boot connected to and whether anything went unverified.
  const storeState = env.OPENFGA_STORE_ID ? 'given' : binding.created ? 'created' : 'found';
  const modelState = reconciled.wrote ? 'written' : 'found';
  const expected = reconciled.expectedButNotAdopted
    ? ` (OPENFGA_MODEL_ID expected ${reconciled.expectedButNotAdopted}, not adopted)`
    : '';
  const skipNote = reconciled.wrote && skip ? ' — WIKISTEAD_SKIP_FGA_MODEL_GUARD=1: this write was not verified' : '';
  log(
    `openfga-resolve: store=${binding.storeId} (${storeState}), model=${reconciled.modelId} ` +
      `(${modelState})${expected}${skipNote}`,
  );
}
