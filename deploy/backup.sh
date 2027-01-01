#!/usr/bin/env bash
# SRS 15.2. Encrypted database dump off the server, then the new files. Keeps 7 daily, 4 weekly, 6 monthly.
set -euo pipefail
: "${BACKUP_DEST:?}" "${AGE_RECIPIENT:?}"
here=$(cd "$(dirname "$0")" && pwd)
PG_EXEC=${PG_EXEC-docker compose -f $here/compose.yml exec -T db}
DB_NAME=${DB_NAME:-phoneshop} DB_OWNER=${DB_OWNER:-phoneshop_owner}
now=${BACKUP_NOW:-now} # overridden only by the drill
file="phoneshop-$(date -u -d "$now" +%Y%m%dT%H%M%SZ).dump.age"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# pipefail: a failed dump stops here, before anything is uploaded or pruned.
$PG_EXEC pg_dump -U "$DB_OWNER" -Fc "$DB_NAME" | age -r "$AGE_RECIPIENT" -o "$tmp/$file"

keep() { # folder count
  rclone copyto "$tmp/$file" "$BACKUP_DEST/$1/$file"
  rclone lsf --files-only "$BACKUP_DEST/$1" | sort -r | tail -n "+$(($2 + 1))" |
    while IFS= read -r old; do rclone deletefile "$BACKUP_DEST/$1/$old"; done
}
keep daily 7
if [[ $(date -u -d "$now" +%u) == 5 ]]; then keep weekly 4; fi
if [[ $(date -u -d "$now" +%d) == 01 ]]; then keep monthly 6; fi

# After the dump, so every file it refers to is included. copy never deletes at the destination.
if [[ -n ${FILES_SOURCE:-} ]]; then rclone copy --immutable "$FILES_SOURCE" "${FILES_BACKUP:?}"; fi
if [[ -n ${BACKUP_PING_URL:-} ]]; then curl -fsS -m 10 "$BACKUP_PING_URL" >/dev/null; fi
echo "backup ok: $file"
