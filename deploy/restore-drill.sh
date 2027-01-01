#!/usr/bin/env bash
# SRS 17.10: proves that the newest backup restores completely. Run it monthly.
#   AGE_IDENTITY=key.txt APP_DB_PASSWORD=... ./restore-drill.sh
# Compare right after a backup taken while the API is stopped, or rows written since will differ.
set -euo pipefail
: "${BACKUP_DEST:?}"
here=$(cd "$(dirname "$0")" && pwd)
PG_EXEC=${PG_EXEC-docker compose -f $here/compose.yml exec -T db}
export PG_EXEC
DB_NAME=${DB_NAME:-phoneshop} DB_OWNER=${DB_OWNER:-phoneshop_owner}
drill=phoneshop_drill
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"; $PG_EXEC dropdb -U "$DB_OWNER" --if-exists '"$drill" EXIT

latest=$(rclone lsf --files-only "$BACKUP_DEST/daily" | sort | tail -n 1)
rclone copyto "$BACKUP_DEST/daily/${latest:?no backup found}" "$tmp/$latest"
"$here/restore.sh" "$tmp/$latest" "$drill"
for d in "$DB_NAME" "$drill"; do $PG_EXEC psql -q -U "$DB_OWNER" -d "$d" < "$here/fingerprint.sql" > "$tmp/$d.txt"; done
diff "$tmp/$DB_NAME.txt" "$tmp/$drill.txt"
echo "drill ok: $latest, $(wc -l < "$tmp/$drill.txt") lines identical"
