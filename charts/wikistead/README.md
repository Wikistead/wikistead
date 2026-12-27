# Wikistead

A self-hostable, multi-tenant collaborative knowledge base. Anonymous real-time editing over a share
link, no account required.

```
helm install wikistead oci://ghcr.io/wikistead/charts/wikistead \
  --namespace wikistead --create-namespace \
  --set host=wiki.example.com \
  --set secrets.generate=true
```

`secrets.generate=true` creates the passwords and keys on the first install. To supply your own Secrets
instead, leave it out and create them first: see `secrets` in `values.yaml`.

Then read the one-time setup token from the server log (`kubectl -n wikistead logs deploy/wikistead-server | grep "setup token"`),
open `https://wiki.example.com/setup`, and create the workspace and its first administrator in the browser. The install
notes print both commands.

## What you have to decide

| Value | Why it is yours to set |
|---|---|
| `host` | Where the application answers. With the default `singleTenant.enabled: true` it is also the one workspace's address: no wildcard DNS or certificate is needed. |
| `singleTenant.enabled` | On by default: one workspace, on `host`, set up in the browser at `/setup` on first install. Turn it off only to host several workspaces on per-workspace subdomains, which needs `workspaceHostTemplate` and `ingress.wildcardHost`. `singleTenant.slug` is the workspace's internal name (empty means `default`); set it only to adopt an existing workspace. |
| `workspaceHostTemplate` | Multi-workspace installs only (the chart refuses it beside `singleTenant.enabled`). The shape of a workspace's address, e.g. `https://{slug}.wiki.example.com`. It is not derived from `host`: a workspace lives one label deeper, so gluing a slug onto the application's own host produces addresses that do not resolve. It only shapes workspace addresses: the chart has no self-serve sign-up, and workspaces are created with the `local-admin` command the install notes print. |
| `trustProxy` | Which proxies the server believes about a client's address and protocol (`X-Forwarded-For`, `X-Forwarded-Proto`). The default, `loopback,uniquelocal`, trusts the private ranges an ingress controller's pods live in; tighten it to the controller's pod CIDR if you know it. Do not empty it behind an ingress: every client then shares the controller's address (one global bucket for each per-IP limit, so one person's failed sign-ins lock everyone out) and sign-in redirects say `http://`. |
| `secrets.existingSecret` | The chart ships no credential. Point this at a secret you made with the tooling you already trust (SOPS, sealed-secrets, an external secret operator). `secrets.generate=true` is a first-install convenience; read the caveat below before relying on it. |
| `revisionsGc.enabled` | On by default: a daily Job that deletes the revisions a workspace's day limit has made eligible. Without something running it, a day limit set in the admin console deletes nothing. Turn it off only if you schedule the same command (`node dist/scripts/revisions-gc.js --prune-retention`, in the server image) yourself. |
| `workspaceRemovalSweep.enabled` | On by default: a daily Job that removes a workspace once the thirty days after an administrator removed it from its settings have passed. Without something running it, a removed workspace stays frozen forever. Turn it off only if you schedule the same command (`node dist/scripts/workspace-removal-sweep.js`, in the server image) yourself. |
| `postgres.enabled` and friends | The five bundled middleware services are single replicas with no backup. A production install turns them off and points at managed ones. |

## Security context

Every pod that runs a Wikistead image (server, collab, web, the migration hook and the CronJobs) meets the
"restricted" [Pod Security Standard](https://kubernetes.io/docs/concepts/security/pod-security-standards/):
no root, no capabilities, no privilege escalation, a read-only root file system. `podSecurityContext` and
`securityContext` set this for all of them, and `server`, `collab` and `web` each take the same two keys for
their own additions.

The bundled middleware is not covered, so a namespace that enforces "restricted" needs managed services instead.

## Start order

Kubernetes starts all pods at once, so the migration Job, OpenFGA, `server` and `collab` each have a `wait-for`
init container that waits for the database and OpenFGA. The server starts without search and file storage, and
uses them once they answer. A slow first start needs nothing from you.
If a service stays unreachable for `waitFor.timeoutSeconds` (300), the init container stops with the reason and
Kubernetes starts it again. To see what a pod is waiting for:

```bash
kubectl -n wikistead logs deployment/wikistead-server -c wait-for
```

## Ingress: two objects

The annotations below are for the community ingress-nginx controller, which
[was retired in March 2026](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/) and gets no more
security fixes. This chart does not install it. Other controllers have not been tested yet.

The chart renders two Ingress resources. The api one carries `rewrite-target: /$1` so `/api/x`
reaches the server as `/x`, and an nginx rewrite annotation applies to a whole Ingress; merging them
would make that rewrite eat `/auth`, `/collab` and everything else.

The security headers (`nosniff`, `Referrer-Policy`, `frame-ancestors 'self'`, and HSTS when the request
arrived over HTTPS) are sent by the application itself, the server and the web image, so the default
`ingress.securityHeaderSnippet=false` loses nothing and works with controllers that refuse
`configuration-snippet` (ingress-nginx 1.12 and later refuse it by default). The snippet remains only as
an opt-in for controllers that allow it.

## Initialization

The server image runs one migration hook:

- `migrate`: the schema. The SQL ships inside the image.

The authorization store needs no hook: at startup the server finds (or, on a new deployment, creates)
its own OpenFGA store and writes the model from the `model.fga` in the image.

## Generated credentials

`secrets.generate=true` mints random credentials on first install and preserves them across upgrades
by reading back what the previous release wrote. Two consequences worth knowing before you choose it:

- Your backups and rotation do not see them unless you copy them somewhere yourself.
- `helm template` and `--dry-run` show different values every time, because reading the previous
  ones needs a cluster. That is expected; it also means you cannot review the real values offline.

An operator who already has a secret store should leave this off.

## Upgrades

```
helm upgrade wikistead oci://ghcr.io/wikistead/charts/wikistead \
  --namespace wikistead --version X.Y.Z -f my-values.yaml
```

What to back up and check first is in the
[self-hosting guide](https://github.com/wikistead/wikistead/blob/main/docs/self-hosting.md#upgrading).

Chart `version` and `appVersion` are both the product version, and images are pinned by tag or, better,
by digest; `image.digest` wins over `image.tag` when both are set. A tag is a name
somebody can move; a digest is the thing that ran.

## Where to report

Report issues on the product repository: <https://github.com/wikistead/wikistead/issues/new/choose>.
The chart source lives there under `charts/wikistead`. Release CI packages it and pushes it to the OCI
registry (`oci://ghcr.io/wikistead/charts`).
