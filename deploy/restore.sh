#!/usr/bin/env bash
# Restores into a NEW database and never overwrites one.
#   AGE_IDENTITY=key.txt APP_DB_PASSWORD=... ./restore.sh <file.dump.age> <new_database>
set -euo pipefail
file=${1:?backup file} db=${2:?new database name}
: "${AGE_IDENTITY:?}" "${APP_DB_PASSWORD:?}"
here=$(cd "$(dirname "$0")" && pwd)
PG_EXEC=${PG_EXEC-docker compose -f $here/compose.yml exec -T db}
DB_OWNER=${DB_OWNER:-phoneshop_owner}

$PG_EXEC createdb -U "$DB_OWNER" -E UTF8 -T template0 --locale=C.UTF-8 "$db"
age -d -i "$AGE_IDENTITY" "$file" |
  $PG_EXEC pg_restore -U "$DB_OWNER" -d "$db" --no-owner --no-privileges --exit-on-error --single-transaction
$PG_EXEC psql -q -U "$DB_OWNER" -d "$db" -v "app_password=$APP_DB_PASSWORD" < "$here/grants.sql" >/dev/null
echo "restored into $db"
