#!/bin/sh
# Wikistead one-command install. POSIX sh. Needs Docker with the Compose plugin.
#
#   ./install.sh                  # serve on https://localhost
#   ./install.sh wiki.example.com # serve on a real host name (certificate over ACME)
#   ./install.sh wiki.lan         # serve on a name of your own network (certificate from Caddy itself)
#
# What it does, in order:
#   1. creates .env from .env.example when there is none;
#   2. fills every empty secret in .env with a fresh random value (set values are never touched, so
#      re-running it is safe and the keys survive restarts and upgrades);
#   3. docker compose up -d;
#   4. waits until the server reports healthy, failing fast if a one-shot step fails;
#   5. prints the URL to open, with the one-time setup token from the server log while setup is open.
set -eu

cd "$(dirname "$0")"

die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die 'docker is not installed (https://docs.docker.com/engine/install/)'
docker compose version >/dev/null 2>&1 || die 'the Docker Compose plugin is missing (docker compose version failed)'
[ -f docker-compose.yml ] || die 'docker-compose.yml is missing next to this script'
[ -f Caddyfile ] || die 'Caddyfile is missing next to this script'

if [ ! -f .env ]; then
  [ -f .env.example ] || die '.env.example is missing next to this script'
  cp .env.example .env
  chmod 600 .env
  echo 'Created .env from .env.example'
fi

# Random bytes without depending on openssl being installed.
rand_hex() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1"
  else od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; fi
}
rand_b64() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -base64 "$1"
  else head -c "$1" /dev/urandom | base64 | tr -d '\n'; fi
}

# Replace `NAME=` (empty) with `NAME=value`, or append it when the line is absent. A non-empty value is kept.
set_if_empty() {
  name=$1 value=$2
  if grep -q "^${name}=." .env; then return 0; fi
  if grep -q "^${name}=" .env; then
    tmp=$(mktemp)
    awk -v n="$name" -v v="$value" 'BEGIN { p = n "=" } index($0, p) == 1 && length($0) == length(p) { print p v; next } { print }' .env > "$tmp"
    cat "$tmp" > .env
    rm -f "$tmp"
  else
    printf '%s=%s\n' "$name" "$value" >> .env
  fi
  echo "Generated ${name}"
}

# Hex for everything that lands in a URL (no characters that need escaping in postgres://user:pass@).
for name in POSTGRES_PASSWORD POSTGRES_APP_PASSWORD MEILI_MASTER_KEY S3_SECRET_KEY GUEST_TOKEN_SECRET; do
  set_if_empty "$name" "$(rand_hex 32)"
done
set_if_empty S3_ACCESS_KEY "wks$(rand_hex 8)"
set_if_empty OIDC_SECRET_ENC_KEY "$(rand_b64 32)"

# True for a name no public certificate authority can vouch for: no dot, or an ending used only on
# private networks.
is_private_name() {
  case "$1" in
    localhost|*.localhost|*.local|*.internal|*.home.arpa) return 0 ;;
    *.lan|*.home|*.localdomain|*.intranet|*.corp|*.private|*.test) return 0 ;;
    *.*) return 1 ;;
    *) return 0 ;;
  esac
}

if [ "${1:-}" != "" ]; then
  case "$1" in
    *[!0-9.]*) ;;
    *) die "use a host name, not an IP address: attachments are served from s3.<host>. A name on your own network works, for example wiki.home.arpa" ;;
  esac
  case "$1" in
    *:*|*/*) die "give only a host name, such as wiki.example.com, without https://, a path or a port" ;;
  esac
  tmp=$(mktemp)
  awk -v v="$1" '/^SITE_HOST=/ { print "SITE_HOST=" v; found = 1; next } { print } END { if (!found) print "SITE_HOST=" v }' .env > "$tmp"
  cat "$tmp" > .env
  rm -f "$tmp"
fi
site_host=$(sed -n 's/^SITE_HOST=//p' .env | tail -n 1)
[ -n "$site_host" ] || site_host=localhost
if is_private_name "$site_host"; then
  set_if_empty CADDY_GLOBAL_OPTIONS local_certs
elif [ "${1:-}" != "" ] && grep -q '^CADDY_GLOBAL_OPTIONS=local_certs$' .env; then
  # Moving from a private name to a public one: ask a public authority again.
  tmp=$(mktemp)
  sed 's/^CADDY_GLOBAL_OPTIONS=local_certs$/CADDY_GLOBAL_OPTIONS=/' .env > "$tmp"
  cat "$tmp" > .env
  rm -f "$tmp"
fi

echo 'Starting Wikistead (the first start pulls the images and can take a few minutes)...'

# Stops with the log of a one-shot step that exited non-zero: the server never starts after that.
stop_if_a_step_failed() {
  for job in migrate openfga-migrate web-shell; do
    cid=$(docker compose ps -a -q "$job" 2>/dev/null || true)
    [ -n "$cid" ] || continue
    state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$cid" 2>/dev/null || true)
    case "$state" in
      'exited 0'|'') ;;
      exited*)
        # Only this run: the container keeps the output of earlier starts.
        docker logs --since "$(docker inspect -f '{{.State.StartedAt}}' "$cid")" --tail 40 "$cid" >&2
        die "the one-shot step '$job' failed ($state); its log is above" ;;
    esac
  done
}

# A server that refuses to start says why in its log and is restarted by Docker.
stop_if_the_server_exited() {
  cid=$(docker compose ps -a -q server 2>/dev/null || true)
  [ -n "$cid" ] || return 0
  [ "$(docker inspect -f '{{.RestartCount}}' "$cid" 2>/dev/null || echo 0)" -gt 0 ] || return 0
  docker logs --tail 40 "$cid" >&2
  die 'the server stopped right after starting; its log is above'
}

docker compose up -d || { stop_if_a_step_failed; stop_if_the_server_exited; die 'docker compose up failed; its message is above (see also: docker compose ps -a)'; }

# Wait for the server's health check.
deadline=$(( $(date +%s) + 600 ))
while :; do
  stop_if_a_step_failed
  cid=$(docker compose ps -q server 2>/dev/null || true)
  health=''
  [ -n "$cid" ] && health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid" 2>/dev/null || true)
  [ "$health" = healthy ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    docker compose ps -a >&2
    die 'the server did not become healthy within 10 minutes (see: docker compose logs server)'
  fi
  sleep 3
done

token=$(docker compose logs --no-color server 2>/dev/null | sed -n 's/.*enter this setup token: \([^ "]*\).*/\1/p' | tail -n 1)

# The log keeps the token after setup is done, so ask the server whether the setup page still exists:
# it answers 404 once it has closed. No answer leaves the token in the output.
if [ -n "$token" ]; then
  setup_status=$(docker compose exec -T server node -e \
    'fetch(`http://127.0.0.1:${process.env.SERVER_PORT || 4000}/setup/status`).then((r) => console.log(r.status))' 2>/dev/null || true)
  if [ "$setup_status" = 404 ]; then token=''; fi
fi

echo
echo "Wikistead is running."
if [ -n "$token" ]; then
  echo "  1. Open      https://${site_host}/setup"
  echo "  2. Enter the setup token: ${token}"
  echo "  3. Name the workspace and create the first administrator."
else
  echo "  Open https://${site_host} (setup has already been completed on this database)."
fi
if is_private_name "$site_host"; then
  echo "  The certificate is Caddy's own, so the browser warns. Accept the warning on the address above and,"
  echo "  once, on https://s3.${site_host} (an error page there is normal), or images and files will not load."
  echo "  To end both warnings, trust Caddy's certificate on each device:"
  echo "    docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt ."
  case "$site_host" in
    localhost|*.localhost) ;;
    *) echo "  Both ${site_host} and s3.${site_host} must point at this machine in your DNS or hosts file." ;;
  esac
fi
