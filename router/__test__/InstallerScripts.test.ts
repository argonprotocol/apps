import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const helpersPath = fileURLToPath(new URL('../../server/scripts/helpers.sh', import.meta.url));
const permissionTestImage = process.env.ARGON_SERVER_PERMISSION_TEST_IMAGE;
const testDirectories: string[] = [];

afterEach(() => {
  for (const directory of testDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('installer disk failures', () => {
  it('stops an active service and records a failure before disk is exhausted', () => {
    const logsDir = mkdtempSync(join(tmpdir(), 'argon-installer-'));
    testDirectories.push(logsDir);

    const result = runHelpersScript(
      logsDir,
      `
        df() {
          printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/test 104857600 99614720 5242880 95%% /test\\n'
        }
        sudo() {
          printf '%s\\n' "$*" > "$TEST_LOGS_DIR/stopped-service"
        }
        ensure_free_disk_space /test 10 argon-miner
      `,
    );

    expect(result.status).toBe(1);
    expect(readFileSync(join(logsDir, 'stopped-service'), 'utf8')).toContain('docker compose stop argon-miner');
    expect(readFileSync(join(logsDir, 'step-ArgonInstall.Failed'), 'utf8')).toContain(
      'Server is running out of disk space (5 GiB available; 10 GiB required)',
    );
  });

  it('reports a disk-specific failure when a command reaches ENOSPC', () => {
    const logsDir = mkdtempSync(join(tmpdir(), 'argon-installer-'));
    testDirectories.push(logsDir);

    const result = runHelpersScript(
      logsDir,
      `run_command "printf 'write failed: No space left on device\\n' >&2; exit 1"`,
    );

    expect(result.status).toBe(1);
    expect(readFileSync(join(logsDir, 'step-ArgonInstall.Failed'), 'utf8')).toContain(
      'Server ran out of disk space while installing. Free disk space and retry.',
    );
  });
});

it.runIf(permissionTestImage).each([
  { umask: '022', mode: '644' },
  { umask: '077', mode: '600' },
])('keeps troubleshooting archives downloadable with umask=$umask', ({ umask, mode }) => {
  const scriptPath = fileURLToPath(new URL('../../server/scripts/create_troubleshooting_gz.sh', import.meta.url));
  const result = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--pull=never',
      '--network',
      'none',
      '--hostname',
      'permission-test',
      '--env',
      `TEST_UMASK=${umask}`,
      '--env',
      `EXPECTED_MODE=${mode}`,
      '--mount',
      `type=bind,src=${scriptPath},dst=/test/server/scripts/create_troubleshooting_gz.sh,readonly`,
      '--entrypoint',
      'bash',
      permissionTestImage!,
      '-c',
      String.raw`
        set -eu
        useradd --uid 10001 --user-group --create-home --shell /bin/bash upload-test
        printf 'upload-test ALL=(root) NOPASSWD: ALL\n' > /etc/sudoers.d/upload-test
        chmod 0440 /etc/sudoers.d/upload-test
        mkdir -p /test/data/argon
        printf '{"fixture":true}\n' > /test/data/argon/bot-state.json
        runuser -u upload-test -- sudo -n bash -c 'umask "$1"; exec /test/server/scripts/create_troubleshooting_gz.sh' collect "$TEST_UMASK" > /tmp/collection.log 2>&1
        archive=$(sed -n 's/.*Bundle ready: //p' /tmp/collection.log)
        test -n "$archive"
        runuser -u upload-test -- tar -tzf "$archive" >/dev/null
        test "$(stat -c %u "$archive")" = 10001
        test "$(stat -c %a "$archive")" = "$EXPECTED_MODE"
        if [ "$TEST_UMASK" = 077 ] && runuser -u nobody -- cat "$archive" >/dev/null 2>&1; then
          echo 'An unrelated user could read the private archive' >&2
          exit 1
        fi
      `,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );

  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

function runHelpersScript(logsDir: string, script: string) {
  return spawnSync(
    'bash',
    [
      '-c',
      `
        logs_dir="$TEST_LOGS_DIR"
        source "$HELPERS_PATH"
        akey="ArgonInstall"
        ${script}
      `,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        HELPERS_PATH: helpersPath,
        TEST_LOGS_DIR: logsDir,
      },
    },
  );
}
