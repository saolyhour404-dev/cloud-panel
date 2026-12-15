#!/bin/sh
set -eu

cd /var/www/html

# Storage may be a mounted volume with host ownership; make it writable by PHP-FPM.
mkdir -p storage/app/backups storage/app/workspaces storage/app/sources storage/app/tmp \
  storage/framework/cache storage/framework/sessions storage/framework/views storage/logs bootstrap/cache
chown -R www-data:www-data storage bootstrap/cache 2>/dev/null || true

wait_for_tcp() {
  host="$1"; port="$2"; name="$3"; tries=0
  until nc -z "$host" "$port" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 60 ]; then echo "Timed out waiting for $name at $host:$port" >&2; exit 1; fi
    sleep 2
  done
}

if [ "${DB_CONNECTION:-pgsql}" = "pgsql" ]; then
  wait_for_tcp "${DB_HOST:-postgres}" "${DB_PORT:-5432}" "PostgreSQL"
fi

MODE="${1:-web}"

if [ "$MODE" = "web" ]; then
  php artisan migrate --force
  php artisan db:seed --force
  if [ -n "${LOCAL_AGENT_TOKEN:-}" ]; then
    php artisan cloud:ensure-local-node || true
  fi
  php artisan config:cache || true
  php artisan route:cache || true
  php artisan view:cache || true
  php-fpm -D
  exec nginx -g 'daemon off;'
fi

exec "$@"
