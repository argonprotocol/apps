#!/usr/bin/env bash
set -uo pipefail
# set -x
# Point this to your install logs directory (override with env if needed)
DIRNAME="$(dirname "$0")"
ROOT_DIR="$(realpath "$DIRNAME/../..")"
INSTALL_LOG_DIR="$ROOT_DIR/logs"
LOG_END="$(date +%s)"
LOG_LINES=20000
LOG_BYTES=$((8 * 1024 * 1024))

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
HOST="$(hostname -s || echo host)"
OUTROOT="/tmp/troubleshooting-${HOST}-${STAMP}"
OUT="${OUTROOT}"
mkdir -p "${OUT}"/{data,docker,install,logs}
COLLECTION_ERRORS="${OUT}/collection-errors.txt"
: > "$COLLECTION_ERRORS"
exec 3>&2
exec 2> >(tee -a "$COLLECTION_ERRORS" >&3)
COLLECTION_ERRORS_TEE_PID=$!

record_collection_error() {
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >&2
}

capture_logs() {
  local output="$1"
  local duration="$2"
  shift 2
  timeout --kill-after=2s "$duration" "$@" 2>&1 | head -c "$LOG_BYTES" > "$output"
  local statuses=("${PIPESTATUS[@]}")
  if (( statuses[0] != 0 || $(wc -c < "$output") >= LOG_BYTES )); then
    record_collection_error "Log capture stopped early or reached its size limit: $(basename "$output"). Available log lines are included."
  fi
}

capture_daily_logs() {
  local prefix="$1"
  local oldest="$2"
  shift 2
  local deadline=$((SECONDS + 30))
  local until="$LOG_END"
  local since=$((until - until % 86400))

  while (( until > oldest )); do
    local duration=$((deadline - SECONDS))
    if (( duration <= 0 )); then break; fi
    if (( duration > 5 )); then duration=5; fi
    local day
    day="$(date -u -d "@$since" +%F 2>/dev/null || date -u -r "$since" +%F)"
    local output="${prefix}.${day}.log"

    if [[ "$1" == journalctl ]]; then
      capture_logs "$output" "${duration}s" "$@" --since "@$since" --until "@$until"
    else
      capture_logs "$output" "${duration}s" "$@" --since "$since" --until "$until"
    fi
    if [[ ! -s "$output" ]]; then rm -f "$output"; fi
    until="$since"
    since=$((until - 86400))
  done

  if (( until > oldest )); then
    record_collection_error "Log history collection reached its time limit: $(basename "$prefix"). Available days are included."
  fi
}

# --- System snapshots ---
{
  echo "---- /etc/os-release ----"; (cat /etc/os-release 2>/dev/null || true)
  echo "---- uname -a ----"; uname -a
  echo "---- timedatectl ----"; (timedatectl 2>/dev/null || true)
  echo "---- date -u ----"; date -u
  echo "---- df -h ----"; df -h
  echo "---- free/vm_stat ----"; (free -m 2>/dev/null || vm_stat 2>/dev/null || true)
  echo "---- uptime ----"; uptime
} > "${OUT}/sysinfo.txt" 2>&1 || true

# --- Docker env snapshots ---
docker system df > "${OUT}/docker/system-df.txt" 2>&1 || true

echo "[*] Container restart summary"
docker ps -a \
  --format 'table {{.Names}}\t{{.ID}}\t{{.Status}}\t{{.RunningFor}}\t{{.Image}}' \
  > "${OUT}/docker/restart-summary.txt"

# Add explicit restart counts, exit codes, health (using inspect template)
docker ps -a -q | while read -r id; do
  docker inspect -f \
'{{.Name}} RestartCount={{.RestartCount}} ExitCode={{.State.ExitCode}} Status={{.State.Status}} StartedAt={{.State.StartedAt}} FinishedAt={{.State.FinishedAt}} Health={{if .State.Health}}{{.State.Health.Status}}{{end}}' \
  "$id"
done >> "${OUT}/docker/restart-summary.txt" 2>/dev/null || true

# --- Network snapshot ---
# --- Network (merged, low-noise) ---
NET_OUT="${OUT}/net-summary.txt"
{
  echo "==== BASIC ===="
  echo "Host: $(hostname -f 2>/dev/null || hostname)"
  echo "Default route:"
  (ip route show default 2>/dev/null || true)
  echo
  echo "Addresses (brief):"
  (ip -brief addr 2>/dev/null || true)
  echo
  echo "DNS (from resolv.conf):"
  (grep -E '^(nameserver|search|options)' /etc/resolv.conf 2>/dev/null || true)

  echo
  echo "==== DOCKER NETWORKS ===="
  docker network ls --format 'NAME={{.Name}} DRIVER={{.Driver}} ID={{.ID}}' 2>/dev/null || true

  # Per-network minimal inspect: name, driver, subnets, container count
  while read -r nid; do
    docker network inspect "$nid" \
      --format '{{.Name}} driver={{.Driver}} subnets={{range .IPAM.Config}}{{.Subnet}} {{end}} containers={{len .Containers}}' \
      2>/dev/null || true
  done < <(docker network ls -q)

} > "$NET_OUT"

# Listening ports (host) and container port mappings, side-by-side
PORTS_OUT="${OUT}/ports-summary.txt"
{
  echo "==== HOST LISTENING TCP PORTS ===="
  if command -v ss >/dev/null 2>&1; then
    ss -lntp 2>/dev/null | awk 'NR==1||/LISTEN/{print}'
  elif command -v netstat >/dev/null 2>&1; then
    netstat -plant 2>/dev/null | awk 'NR==2||/LISTEN/{print}'
  fi

  echo
  echo "==== CONTAINER PORT MAPPINGS ===="
  docker ps --format 'NAME={{.Names}}  PORTS={{.Ports}}  ID={{.ID}}' 2>/dev/null || true
} > "$PORTS_OUT"


echo "[*] Host & Docker summaries"
docker info > "${OUT}/docker/info.txt" 2>&1 || true
docker version > "${OUT}/docker/version.txt" 2>&1 || true
docker ps -a > "${OUT}/docker/ps-a.txt" 2>&1 || true
docker compose ls > "${OUT}/docker/compose-ls.txt" 2>&1 || true

echo "[*] Capturing logs for all containers"
# Dump stdout/stderr (human-readable) + metadata for every container
timeout --kill-after=2s 15s docker ps -a --format '{{.ID}} {{.Names}}' | head -n 50 | while read -r id name; do
  safe="${name//\//_}"
  docker inspect "$id" > "${OUT}/docker/${safe}.inspect.json" 2>&1 || true
  created="$(timeout --kill-after=2s 5s docker inspect --format '{{.Created}}' "$id" 2>/dev/null)"
  oldest=0
  if [[ -n "$created" ]]; then oldest="$(date -u -d "$created" +%s 2>/dev/null || echo 0)"; fi
  capture_daily_logs "${OUT}/logs/${safe}" "$oldest" docker logs --timestamps --details "$id"
done

if command -v journalctl >/dev/null 2>&1; then
  echo "[*] Capturing retained logs across container upgrades"
  if ! timeout --kill-after=2s 15s journalctl --disk-usage > "${OUT}/docker/journal-disk-usage.txt" 2>&1; then
    record_collection_error "Could not read journal disk usage."
  fi

  JOURNAL_CONTAINER_NAMES="${OUT}/docker/journal-container-names.txt"
  JOURNAL_CONTAINER_NAMES_ERROR="${OUT}/docker/journal-container-names.error.txt"
  if timeout --kill-after=2s 30s journalctl --no-pager -F CONTAINER_NAME > "$JOURNAL_CONTAINER_NAMES" 2> "$JOURNAL_CONTAINER_NAMES_ERROR"; then
    while read -r name; do
      [[ -z "$name" ]] && continue
      safe="${name//[^[:alnum:]_.-]/_}"
      oldest="$(timeout --kill-after=2s 5s journalctl --quiet --no-pager -o short-unix CONTAINER_NAME="$name" | head -n 1 | cut -d. -f1)"
      if [[ ! "$oldest" =~ ^[0-9]+$ ]]; then oldest=0; fi
      capture_daily_logs "${OUT}/logs/${safe}.journal" "$oldest" journalctl --no-pager -o short-iso-precise \
        -n "$LOG_LINES" CONTAINER_NAME="$name"
    done < <(head -n 50 "$JOURNAL_CONTAINER_NAMES")
  else
    record_collection_error "Could not enumerate retained container journals."
  fi
fi

echo "[*] Copying install logs"
if [[ -d "$INSTALL_LOG_DIR" ]]; then
  while IFS= read -r -d '' file; do
    relative="${file#"$INSTALL_LOG_DIR/"}"
    mkdir -p "$OUT/install/$(dirname "$relative")"
    capture_logs "$OUT/install/$relative" 30s tail -n "$LOG_LINES" "$file"
  done < <(timeout --kill-after=2s 15s find "$INSTALL_LOG_DIR" -maxdepth 2 -type f -print0)
else
  echo "INSTALL_LOG_DIR '$INSTALL_LOG_DIR' not found" > "${OUT}/install/README.txt"
fi

# --- Security snapshot (low-noise) ---
mkdir -p "${OUT}/security"
SEC="${OUT}/security"
SINCE="$(date -u -d '48 hours ago' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -v -48H -u +%Y-%m-%dT%H:%M:%SZ)"

# 1) Auth & sudo
{
  echo "==== AUTH/SUDO (last 48h) ===="
  if command -v journalctl >/dev/null 2>&1; then
    echo "-- sshd --"; journalctl -u ssh -u sshd --since="$SINCE" --no-pager || true
    echo "-- sudo --"; journalctl _COMM=sudo --since="$SINCE" --no-pager || true
  else
    # Non-systemd fallback (Debian/Ubuntu): /var/log/auth.log; (RHEL): /var/log/secure
    for f in /var/log/auth.log /var/log/secure; do [[ -f $f ]] && echo "-- $f --" && tail -n 500 "$f"; done
    [[ -f /var/log/sudo.log ]] && echo "-- /var/log/sudo.log --" && tail -n 500 /var/log/sudo.log
  fi
} > "${SEC}/auth-sudo-48h.txt" 2>&1 || true

# 2) SSH config (sanitized, effective)
{
  echo "==== sshd -T (effective) ===="; (sshd -T 2>/dev/null || true)
  echo; echo "==== /etc/ssh/sshd_config ===="; (sed 's/^\(.*PasswordAuthentication.*\)/\1/g' /etc/ssh/sshd_config 2>/dev/null || true)
} > "${SEC}/ssh-config.txt" 2>&1 || true

# 3) Accounts & access
{
  echo "==== SUDOERS MEMBERS ===="; (getent group sudo 2>/dev/null || getent group wheel 2>/dev/null || true)
  echo; echo "==== LAST LOGINS (recent) ===="; (last -n 50 2>/dev/null || true)
  echo; echo "==== FAILED LOGINS (recent) ===="; (lastb -n 50 2>/dev/null || true)
} > "${SEC}/accounts.txt" 2>&1 || true

# 4) Firewall & listening services
{
  echo "==== UFW ===="; (ufw status verbose 2>/dev/null || true)
  echo; echo "==== iptables-save ===="; (iptables-save 2>/dev/null || true)
  echo; echo "==== nft list ruleset (if nftables) ===="; (nft list ruleset 2>/dev/null || true)
  echo; echo "==== LISTENING TCP (host) ====";
  if command -v ss >/dev/null 2>&1; then ss -lntp 2>/dev/null | awk 'NR==1||/LISTEN/'; else netstat -plant 2>/dev/null | awk 'NR==2||/LISTEN/'; fi
} > "${SEC}/firewall-ports.txt" 2>&1 || true

# 5) Auditd / Fail2ban (if present)
{
  echo "==== auditd status ===="; (auditctl -s 2>/dev/null || true)
  echo; echo "==== aureport --summary (48h) ===="; (aureport --summary --start "$SINCE" 2>/dev/null || true)
} > "${SEC}/auditd.txt" 2>&1 || true

{
  echo "==== fail2ban (status & last 200 log lines) ===="
  (fail2ban-client status 2>/dev/null || true)
  for f in /var/log/fail2ban.log /var/log/fail2ban/fail2ban.log; do
    [[ -f $f ]] && echo "-- $f --" && tail -n 200 "$f"
  done
} > "${SEC}/fail2ban.txt" 2>&1 || true

# 6) Scheduled tasks (quick visibility)
{
  echo "==== systemd timers ===="; (systemctl list-timers --all 2>/dev/null || true)
  echo; echo "==== crontab (root) ===="; (crontab -l 2>/dev/null || true)
  echo; echo "==== /etc/cron.* ===="; for d in /etc/cron.hourly /etc/cron.daily /etc/cron.weekly /etc/cron.d; do [[ -d $d ]] && echo "-- $d --" && ls -l "$d"; done
} > "${SEC}/schedules.txt" 2>&1 || true

# 7) Privileged binaries snapshot (bounded)
{
  echo "==== setuid/setgid binaries (top 200) ====";
  find / -xdev \( -perm -4000 -o -perm -2000 \) -type f 2>/dev/null | head -n 200 | sort
  echo; echo "==== file capabilities (if setcap exists) ====";
  command -v getcap >/dev/null 2>&1 && getcap -r / 2>/dev/null | head -n 200 || true
} > "${SEC}/priv-binaries.txt" 2>&1 || true

# 8) Docker security posture (containers & images)
{
  echo "==== Containers (caps/privileged/seccomp/apparmor) ===="
  docker ps -a -q | while read -r id; do
    docker inspect -f \
'Name={{.Name}} Privileged={{.HostConfig.Privileged}} CapAdd={{.HostConfig.CapAdd}} CapDrop={{.HostConfig.CapDrop}} Seccomp={{.HostConfig.SecurityOpt}} AppArmor={{index .AppArmorProfile}} User={{.Config.User}} Mounts={{range .Mounts}}{{.Type}}:{{.Source}}->{{.Destination}};{{end}}' \
    "$id" 2>/dev/null || true
  done
  echo; echo "==== Image digests & creation ===="
  docker images --digests --format 'REPO={{.Repository}} TAG={{.Tag}} DIGEST={{.Digest}} ID={{.ID}} CREATED={{.CreatedSince}} SIZE={{.Size}}' 2>/dev/null || true
} > "${SEC}/docker-hardening.txt" 2>&1 || true

# 9) One-page rollup
{
  echo "== SECURITY ROLLUP (last 48h window: $SINCE .. now UTC) =="
  echo; echo "-- Failed logins (count) --"; (lastb 2>/dev/null | wc -l || echo 0)
  echo; echo "-- sshd recent errors --"; (command -v journalctl >/dev/null && journalctl -u ssh -u sshd -p err --since="$SINCE" --no-pager | tail -n 50 || true)
  echo; echo "-- sudo errors --"; (command -v journalctl >/dev/null && journalctl _COMM=sudo -p err --since="$SINCE" --no-pager | tail -n 50 || true)
  echo; echo "-- Docker privileged containers --"; grep -c 'Privileged=true' "${SEC}/docker-hardening.txt" 2>/dev/null || echo 0
  echo; echo "-- Listening services --"; (grep -E 'LISTEN|Proto' "${OUT}/ports-summary.txt" 2>/dev/null || true)
} > "${OUT}/security-summary.txt" 2>&1 || true

# Data folders
echo "[*] Copying data folders"
shopt -s nullglob
server_data_paths=("$ROOT_DIR"/data/argon/bot* "$ROOT_DIR"/data/argon/router.sqlite* "$ROOT_DIR"/data/argon/router)
shopt -u nullglob

if (( ${#server_data_paths[@]} )); then
  if ! rsync -a --delete "${server_data_paths[@]}" "$OUT/data"; then
    record_collection_error "Some server data files could not be copied. Continuing with a partial bundle."
  fi
else
  record_collection_error \
    "No server data paths matched $ROOT_DIR/data/argon/bot* or $ROOT_DIR/data/argon/router.sqlite*. Continuing without server data."
fi

exec 2>&3
wait "$COLLECTION_ERRORS_TEE_PID"
exec 3>&-

if [[ ! -s "$COLLECTION_ERRORS" ]]; then
  echo "No collection errors." > "$COLLECTION_ERRORS"
fi

echo "[*] Creating archive"
ARCHIVE="${OUTROOT}.tar.gz"
if ! tar -C "$(dirname "$OUTROOT")" -czf "$ARCHIVE" "$(basename "$OUTROOT")"; then
  echo "[x] Failed to create archive: $ARCHIVE" >&2
  exit 1
fi

if [[ -n "${SUDO_UID:-}" && -n "${SUDO_GID:-}" ]]; then
  if ! chown -- "${SUDO_UID}:${SUDO_GID}" "$ARCHIVE"; then
    echo "[x] Failed to make archive readable by the requesting user: $ARCHIVE" >&2
    exit 1
  fi
fi

echo "[✓] Bundle ready: $ARCHIVE"
