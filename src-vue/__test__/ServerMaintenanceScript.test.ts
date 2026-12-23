import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ServerMaintenanceSnapshotSchema } from '@argonprotocol/apps-core';

const scriptTest = it.skipIf(process.platform === 'win32');
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'argon-host-status-'));
  for (const folder of ['server/scripts', 'bin', 'etc', 'usr/share/distro-info', 'run'])
    mkdirSync(join(root, folder), { recursive: true });
  let publisher = readFileSync('server/scripts/server_status.sh', 'utf8');
  for (const path of ['/etc/', '/usr/share/', '/run/']) publisher = publisher.replaceAll(path, root + path);
  writeFileSync(join(root, 'server/scripts/server_status.sh'), publisher);
  writeFileSync(join(root, 'etc/os-release'), 'ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04 LTS"\nVERSION_CODENAME=noble\n');
  writeFileSync(join(root, 'usr/share/distro-info/ubuntu.csv'), 'series,eol,eol-server\nnoble,2099-05-31,2099-05-31\n');
  writeFileSync(join(root, 'pro-version'), '38ubuntu0~24.04');
  writeFileSync(
    join(root, 'updates.json'),
    JSON.stringify({
      _schema_version: 'v1',
      result: 'success',
      data: {
        attributes: {
          unattended_upgrades_running: true,
          unattended_upgrades_last_run: '2026-11-30T08:00:00',
          unattended_upgrades_disabled_reason: null,
        },
      },
    }),
  );
  writeFileSync(
    join(root, 'bin/pro'),
    `#!/bin/bash
if [[ -f "$HOST_TEST_ROOT/pro-failed" ]]; then exit 1; fi
case "$*" in
  version) cat "$HOST_TEST_ROOT/pro-version" ;;
  'api u.unattended_upgrades.status.v1') cat "$HOST_TEST_ROOT/updates.json" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  for (const [command, body] of Object.entries({
    flock: 'exit 0',
    timeout: 'shift; exec "$@"',
    stat: 'echo 1796032800',
    systemctl: 'echo LoadState=not-found; exit 4',
    journalctl: 'exit 1',
  })) {
    writeFileSync(join(root, 'bin', command), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  env = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOST_TEST_ROOT: root };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function publish() {
  const result = spawnSync('bash', [join(root, 'server/scripts/server_status.sh')], { env, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  return ServerMaintenanceSnapshotSchema.parse(
    JSON.parse(readFileSync(join(root, 'maintenance-status/status.json'), 'utf8')),
  );
}

scriptTest('publishes raw facts atomically and preserves the last snapshot when collection fails', () => {
  writeFileSync(join(root, 'run/reboot-required'), '');
  const report = publish();
  expect(report.osRelease).toContain('VERSION_CODENAME=noble');
  expect(report.ubuntuReleases).toContain('2099-05-31');
  expect(report.rebootRequired).toBe(true);
  expect(report.updates?.data.attributes.unattended_upgrades_running).toBe(true);
  expect(report.upgradeStamp).toBe('1796032800');
  expect(report.securityUpdates).toEqual({ unit: 'LoadState=not-found', journal: '' });
  writeFileSync(join(root, 'bin/journalctl'), '#!/bin/bash\necho "Journal access failed" >&2\nexit 1\n', {
    mode: 0o755,
  });
  const unavailableJob = publish();
  expect(unavailableJob.securityUpdates?.error).toContain('Could not read security update results');
  expect(unavailableJob.rebootRequired).toBe(true);
  writeFileSync(join(root, 'pro-failed'), '');
  expect(publish().updates).toBeNull();
  const file = join(root, 'maintenance-status/status.json');
  const previous = readFileSync(file, 'utf8');
  writeFileSync(join(root, 'bin/jq'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  expect(spawnSync('bash', [join(root, 'server/scripts/server_status.sh')], { env }).status).not.toBe(0);
  expect(readFileSync(file, 'utf8')).toBe(previous);
});
