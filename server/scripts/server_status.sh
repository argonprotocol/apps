#!/usr/bin/env bash
set -euo pipefail
umask 022

SERVER_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STATUS_DIR="$SERVER_ROOT/maintenance-status"
mkdir -p "$STATUS_DIR"
chmod 0755 "$STATUS_DIR"
exec 9>"$STATUS_DIR/.status.lock"
flock -w 15 -x 9
staging="$(mktemp "$STATUS_DIR/.status-XXXXXX")"
trap 'rm -f "$staging"' EXIT

updates="$(timeout 10s pro api u.unattended_upgrades.status.v1 2>/dev/null || true)"
if ! jq -e 'type == "object"' <<< "$updates" >/dev/null 2>&1; then updates=null; fi
pro_version="$(timeout 3s pro version 2>/dev/null || true)"
upgrade_stamp="$(stat -c %Z /var/lib/apt/periodic/upgrade-stamp 2>/dev/null || true)"
unit=argon-security-updates.service
unit_status=''
journal=''
security_error=''
if ! unit_status=$(timeout 5s systemctl show "$unit" --property=LoadState,ActiveState,SubState,InvocationID 2>/dev/null); then
  if [[ "$unit_status" != *'LoadState=not-found'* ]]; then security_error='Could not read the security update service. Retry Report.'; fi
fi
journal_code=0
journal=$(timeout 5s journalctl --quiet --no-pager --output=cat --reverse --grep '^ARGON_SECURITY_UPDATES ' -n 2000 -u "$unit" 2>&1) || journal_code=$?
if [[ "$journal_code" != 0 ]]; then
  # With --quiet, grep's no-match exit is 1 with no output. Actual errors include diagnostics.
  if [[ "$journal_code" != 1 || -n "$journal" ]]; then
    security_error='Could not read security update results. Retry Report.'
  fi
fi
releases=/usr/share/distro-info/ubuntu.csv
if [[ ! -f "$releases" ]]; then releases=/dev/null; fi
reboot_required=false
if [[ -f /run/reboot-required ]]; then reboot_required=true; fi

jq -n --rawfile osRelease /etc/os-release --rawfile ubuntuReleases "$releases" \
  --arg proVersion "$pro_version" --argjson updates "$updates" \
  --arg upgradeStamp "$upgrade_stamp" --arg unit "$unit_status" --arg journal "$journal" --arg securityError "$security_error" \
  --argjson rebootRequired "$reboot_required" --arg generatedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{ $osRelease, $ubuntuReleases, $proVersion, $updates, $rebootRequired, $generatedAt, $upgradeStamp,
     securityUpdates: ({ $unit, $journal } + (if $securityError == "" then {} else {error:$securityError} end)) }' > "$staging"
chmod 0644 "$staging"
mv -f "$staging" "$STATUS_DIR/status.json"
