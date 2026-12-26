#!/usr/bin/env bash
set -euo pipefail
umask 077

ACTION="${1:-create}"
best_effort=false
if [[ "$ACTION" == create && "${2:-}" == --best-effort ]]; then
  best_effort=true
  SERVER_ROOT="$(cd "${3:?A source directory is required}" && pwd)"
  SERVER_DIR="$SERVER_ROOT/server"
else
  SERVER_DIR="$(cd "$(dirname "$0")/.." && pwd)"
  SERVER_ROOT="$(dirname "$SERVER_DIR")"
  cd "$SERVER_DIR"
fi
DATA_DIR="$SERVER_ROOT/data/argon"
ROUTER_DB="$DATA_DIR/router/router.sqlite"
BACKUP_DIR="$SERVER_ROOT/backups"
LOG_FILE="$BACKUP_DIR/backup.log"
cold_backup=false
if [[ "$ACTION" == create && "${2:-}" == --cold ]]; then cold_backup=true; fi

mkdir -p "$BACKUP_DIR"
touch "$LOG_FILE"
if [[ "$(id -u)" == 0 ]]; then
  if [[ -n "${SUDO_UID:-}" && -n "${SUDO_GID:-}" ]]; then
    chown -- "${SUDO_UID}:${SUDO_GID}" "$BACKUP_DIR" "$LOG_FILE"
  else
    chown --reference="$SERVER_ROOT" "$BACKUP_DIR" "$LOG_FILE"
  fi
fi
exec > >(tee -a "$LOG_FILE") 2> >(tee -a "$LOG_FILE" >&2)
echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Starting backup action: $ACTION"

restart_bot=false
restart_containers=''
staging=""
pending_archive=""
cleanup() {
  status=$?
  if [[ -n "$staging" ]]; then rm -rf "$staging" || status=$?; fi
  if [[ -n "$pending_archive" ]]; then rm -f "$pending_archive" || status=$?; fi
  if [[ "$restart_bot" == true && ( "$status" != 0 || "${BACKUP_KEEP_BOT_STOPPED:-false}" != true ) ]]; then
    docker compose start bot || status=$?
  fi
  for container in $restart_containers; do
    timeout 30s docker start "$container" || status=$?
  done
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Finished backup action: $ACTION (exit $status)"
  exit "$status"
}
trap cleanup EXIT
if [[ "$best_effort" == true ]]; then trap 'exit 124' TERM; fi

exec 9>"$BACKUP_DIR/.backup.lock"
if ! flock -n 9; then
  echo "Another backup or restore is running. Try again when it finishes." >&2
  exit 1
fi
shopt -s nullglob

has_application_data() {
  local source
  for source in "$DATA_DIR"/bot-* "$DATA_DIR"/bot.sqlite "$ROUTER_DB" "$DATA_DIR"/router.sqlite \
    "$DATA_DIR"/miningFrames.json "$DATA_DIR"/storage-version.json "$DATA_DIR"/ethereum-gateway-activities.json "$DATA_DIR"/mining-activities.json; do
    if [[ "$source" == *.tmp ]]; then continue; fi
    if [[ -e "$source" || -L "$source" ]]; then return 0; fi
  done
  return 1
}

if [[ "$ACTION" == "create" ]] && ! has_application_data; then
  if [[ "$best_effort" == true ]]; then
    echo "No application files could be copied. Check the source data and permissions, then retry setup." >&2
    exit 1
  fi
  echo "No application data to back up."
  exit 0
fi

# The deployed JSON bot has an independent HTTP shutdown handler that can exit before storage drains.
stop_bot_for_backup() {
  local json_bot=false running_services container containers source connected started_at
  if [[ "$best_effort" == true || ! -f "$DATA_DIR/bot.sqlite" ]]; then
    for source in "$DATA_DIR"/bot-* "$DATA_DIR"/miningFrames.json "$DATA_DIR"/storage-version.json \
      "$DATA_DIR"/ethereum-gateway-activities.json "$DATA_DIR"/mining-activities.json; do
      if [[ -e "$source" && "$source" != *.tmp ]]; then json_bot=true; break; fi
    done
  fi
  if [[ "$best_effort" == true ]]; then
    if [[ "$json_bot" == false ]]; then return; fi
    if ! containers=$(timeout 15s docker ps --filter "label=com.docker.compose.project.working_dir=$SERVER_DIR" \
      --filter label=com.docker.compose.service=bot --format '{{.ID}}'); then
      return 1
    fi
    for container in $containers; do
      restart_containers="$restart_containers $container"
      if ! timeout 130s docker stop -t 120 "$container"; then return 1; fi
      if [[ "$(timeout 15s docker inspect -f '{{.State.Running}}' "$container")" != false ]]; then return 1; fi
    done
    return
  fi
  if [[ "$json_bot" == false && "$ACTION" != stop-bot && "$cold_backup" == false ]]; then return; fi

  running_services="$(docker compose --profile=all ps --status running --services)"
  if grep -qx bot <<< "$running_services"; then
    if [[ "$json_bot" == true && "$cold_backup" == false ]]; then
      # Hold the listener open until the JSON storage shutdown handler finishes.
      if ! read -r -t 10 connected < <(docker compose exec -T bot node -e '
        const socket = new WebSocket("ws://127.0.0.1:" + process.env.PORT);
        socket.onopen = () => console.log("connected");
        socket.onerror = () => process.exit(1);
        setTimeout(() => process.exit(1), 130_000).unref();
      ') || [[ "$connected" != connected ]]; then
        echo "Could not reach the running JSON bot. Wait for it to start, then retry." >&2
        exit 1
      fi
    fi
    restart_bot=true
    docker compose stop -t 120 bot
  fi

  container="$(docker compose ps -aq bot)"
  if [[ -z "$container" ]]; then return; fi
  if [[ "$cold_backup" == true ]]; then
    if [[ "$(docker inspect -f '{{.State.Running}}' "$container")" != false ]]; then
      echo 'The bot is still running. No cold backup was created.' >&2
      exit 1
    fi
    return
  fi
  if [[ "$(docker inspect -f '{{.State.ExitCode}}' "$container")" != 0 ]]; then
    echo "The bot did not stop cleanly. Start it and retry." >&2
    exit 1
  fi
  # Restoring JSON can leave a stopped SQLite container whose logs belong to the previous data.
  if [[ "$json_bot" == true && "$restart_bot" == true ]]; then
    started_at="$(docker inspect -f '{{.State.StartedAt}}' "$container")"
    if ! docker logs --since "$started_at" --tail 100 "$container" 2>&1 | grep -Fx 'STORAGE SHUTDOWN COMPLETE' >/dev/null; then
      echo "The JSON bot did not finish writing its data. Start the bot and retry." >&2
      exit 1
    fi
  fi
}

if [[ "$ACTION" == stop-bot ]]; then
  stop_bot_for_backup
  restart_bot=false
  exit 0
fi

staging="$(mktemp -d "$BACKUP_DIR/.snapshot-XXXXXX")"

copy_backup_file() {
  local source="$1" destination="$2" name="${1#"$DATA_DIR/"}"
  if [[ "$best_effort" == true ]]; then
    if [[ ! -L "$source" ]] && mkdir -p "$(dirname "$destination")"; then
      if [[ "$source" == *.sqlite ]]; then
        if (cd "$(dirname "$destination")" && timeout 45s sqlite3 -readonly "$source" '.timeout 10000' ".backup '${destination##*/}'") && \
          [[ "$(timeout 15s sqlite3 -readonly "$destination" 'PRAGMA integrity_check')" == ok ]]; then
          rm -f -- "$destination-wal" "$destination-shm"
          return
        fi
      elif timeout 45s cp -a -- "$source" "$destination"; then
        return
      fi
    fi
    rm -f -- "$destination" "$destination-wal" "$destination-shm"
    printf 'Skipped backup file: %s\n' "$name"
    return
  fi
  if [[ -L "$source" ]]; then echo "Cannot back up symlink: $name" >&2; exit 1; fi
  if [[ "$source" == *.sqlite ]]; then
    (cd "$(dirname "$destination")" && sqlite3 -readonly "$source" '.timeout 10000' ".backup '${destination##*/}'")
  else
    cp -a "$source" "$destination"
  fi
}

if [[ "$ACTION" == "create" ]]; then
  mkdir -p "$staging/data/argon"
  copy_json=true
  if [[ "$best_effort" == true ]]; then
    if ! stop_bot_for_backup; then
      copy_json=false
    fi
  else
    stop_bot_for_backup
  fi

  router_source="$ROUTER_DB"
  if [[ ! -f "$router_source" ]]; then router_source="$DATA_DIR/router.sqlite"; fi
  sources=("$DATA_DIR"/bot-* "$DATA_DIR"/miningFrames.json "$DATA_DIR"/storage-version.json \
    "$DATA_DIR"/bot.sqlite "$router_source" "$DATA_DIR"/ethereum-gateway-activities.json "$DATA_DIR"/mining-activities.json)
  for source in "${sources[@]}"; do
    if [[ ! -e "$source" ]]; then continue; fi
    name="$(basename "$source")"
    if [[ "$name" == *.tmp ]]; then continue; fi
    if [[ "$copy_json" == false && "$name" != *.sqlite ]]; then
      printf 'Skipped backup file: %s (could not confirm the bot stopped)\n' "$name"
      continue
    fi
    if [[ "$best_effort" == true && -d "$source" && ! -L "$source" ]]; then
      if ! timeout 15s find "$source" ! -type d -print0 > "$staging/files"; then
        printf 'Skipped backup file: unreadable contents of %s\n' "$name"
      fi
      while IFS= read -r -d '' entry; do
        if [[ "$entry" == *.tmp ]]; then continue; fi
        copy_backup_file "$entry" "$staging/data/argon/${entry#"$DATA_DIR/"}"
      done < "$staging/files"
    else
      copy_backup_file "$source" "$staging/data/argon/$name"
    fi
  done
  if [[ -z "$(find "$staging/data/argon" -type f -print -quit)" ]]; then
    echo "No application files could be copied. Check the source data and permissions, then retry setup." >&2
    exit 1
  fi

  archive="$BACKUP_DIR/argon-server-databases-$(date -u +%Y%m%dT%H%M%SZ)-${staging##*-}.tar.gz"
  pending_archive="$archive.tmp"
  tar --exclude='*.tmp' -C "$staging" -czf "$pending_archive" data
  mv "$pending_archive" "$archive"
  if [[ "$(id -u)" == 0 ]]; then
    if [[ -n "${SUDO_UID:-}" && -n "${SUDO_GID:-}" ]]; then
      chown -- "${SUDO_UID}:${SUDO_GID}" "$archive"
    else
      chown --reference="$SERVER_ROOT" "$archive"
    fi
  fi
  echo "Backup bytes: $(wc -c < "$archive")"
  echo "Backup ready: $archive"
elif [[ "$ACTION" == "restore" ]]; then
  archive="${2:?A backup archive is required}"
  echo "Restoring backup: $archive"
  # Validate the whole archive before replacing data, and reject links or paths outside the data selection.
  tar -tvzf "$archive" | awk 'substr($0,1,1) !~ /[-d]/ { exit 1 }'
  while IFS= read -r member; do
    case "$member" in
      /*|*\\*|../*|*/../*|*/..) echo "Invalid backup path: $member" >&2; exit 1 ;;
    esac
    case "$member" in
      data/|data/argon/|data/argon/bot-*|data/argon/bot.sqlite|data/argon/router.sqlite|data/argon/miningFrames.json|data/argon/storage-version.json|data/argon/ethereum-gateway-activities.json|data/argon/mining-activities.json) ;;
      *) echo "Unexpected backup entry: $member" >&2; exit 1 ;;
    esac
  done < <(tar -tzf "$archive")
  tar -xzf "$archive" -C "$staging" --no-same-owner --no-same-permissions
  if [[ ! -d "$staging/data/argon" || -z "$(ls -A "$staging/data/argon")" ]]; then
    echo "The archive contains no application data." >&2
    exit 1
  fi
  shopt -s nullglob
  for database in "$staging/data/argon/"*.sqlite; do
    if [[ "$(sqlite3 -readonly "$database" 'PRAGMA integrity_check')" != ok ]]; then
      echo "Invalid backup database: $(basename "$database")" >&2
      exit 1
    fi
  done

  if has_application_data && [[ "${3:-}" != "--replace" ]]; then
    echo "Restore requires an empty installation." >&2
    exit 1
  fi

  running_services="$(docker compose --profile=all ps --status running --services)"
  if grep -qx bot <<< "$running_services"; then
    docker compose stop -t 120 bot
  fi

  restart_router=false
  if grep -qx router <<< "$running_services"; then
    restart_router=true
    docker compose stop router
  fi
  (umask 022; mkdir -p "$DATA_DIR/router")
  rm -f "$ROUTER_DB" "$ROUTER_DB-wal" "$ROUTER_DB-shm"
  rm -rf "$DATA_DIR"/bot-* "$DATA_DIR"/bot.sqlite* "$DATA_DIR"/router.sqlite* \
    "$DATA_DIR"/miningFrames.json "$DATA_DIR"/storage-version.json "$DATA_DIR"/ethereum-gateway-activities.json "$DATA_DIR"/mining-activities.json
  # Preserve the owner and permissions of the live chain data directory.
  cp -a "$staging/data/argon/"* "$DATA_DIR/"
  if [[ -f "$DATA_DIR/router.sqlite" ]]; then mv "$DATA_DIR/router.sqlite" "$ROUTER_DB"; fi
  if [[ "$restart_router" == true ]]; then docker compose up -d --no-deps router; fi
  echo "Backup restored. The bot remains stopped."
else
  echo "Usage: server_backup.sh create [--cold] | stop-bot | restore <archive> [--replace]" >&2
  exit 1
fi
