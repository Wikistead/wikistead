// The one way a standalone command that uses the permission store starts.
//
// The server finds its OpenFGA store at boot, so most installs name none in the environment, and a
// command does not boot the server. Frameworks with the same split give commands one shared way to load
// the application before their own code runs, such as Django's BaseCommand
// (docs.djangoproject.com/en/5.2/howto/custom-management-commands/) or a Rails task that depends on
// :environment (guides.rubyonrails.org/command_line.html).
import { fgaClient, resolveFgaReadOnly } from '@wikistead/authz'
import { bootErrorTracking } from '@wikistead/hooks'

export interface StoreCommandContext {
  /** The client bound to the store that was found. */
  fga: typeof fgaClient
  /** For a command that writes models and so builds a client of its own. */
  storeId: string
}

/** Reports errors under `job:<name>`, finds the store (never creating one), then runs the command. */
export async function runStoreCommand(name: string, run: (context: StoreCommandContext) => unknown): Promise<void> {
  await bootErrorTracking(`job:${name}`)
  const { storeId } = await resolveFgaReadOnly(process.env, { who: name })
  await run({ fga: fgaClient, storeId })
}
