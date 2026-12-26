import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  SecurityUpdatesSchema,
  getSecurityUpdateStatus,
  ServerMaintenanceSnapshotSchema,
} from '@argonprotocol/apps-core';

// This harness executes Ubuntu scripts with POSIX paths, executables and file permissions.
const scriptTest = it.skipIf(process.platform === 'win32');

let root: string;
let script: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), 'argon-security-updates-'));
  for (const folder of ['bin', 'run/lock', 'etc', 'server/scripts'])
    fs.mkdirSync(path.join(root, folder), { recursive: true });
  script = path.join(root, 'security_updates.sh');
  fs.writeFileSync(
    script,
    fs
      .readFileSync('server/scripts/security_updates.sh', 'utf8')
      .replaceAll('/run/', root + '/run/')
      .replaceAll('/etc/os-release', root + '/etc/os-release'),
  );
  fs.writeFileSync(
    path.join(root, 'server/scripts/server_status.sh'),
    fs
      .readFileSync('server/scripts/server_status.sh', 'utf8')
      .replaceAll('/etc/', root + '/etc/')
      .replaceAll('/usr/share/', root + '/usr/share/')
      .replaceAll('/var/lib/', root + '/var/lib/'),
  );
  fs.writeFileSync(path.join(root, 'etc/os-release'), 'ID=ubuntu\nVERSION_CODENAME=noble\n');
  fs.writeFileSync(
    path.join(root, 'policy'),
    [
      'Unattended-Upgrade::Allowed-Origins\t',
      'Unattended-Upgrade::Allowed-Origins::\t${distro_id}:${distro_codename}',
      'Unattended-Upgrade::Allowed-Origins::security\t${distro_id}:${distro_codename}-security',
      'Unattended-Upgrade::Allowed-Origins::\t${distro_id}ESMApps:${distro_codename}-apps-security',
      'Unattended-Upgrade::Allowed-Origins::\t${distro_id}ESM:${distro_codename}-infra-security',
      'Unattended-Upgrade::Automatic-Reboot\tfalse',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(root, 'state.json'),
    JSON.stringify({ state: 'absent', packages: '1', launches: 0, journal: [] }),
  );
  const native = path.join(root, 'native.cjs');
  fs.writeFileSync(
    native,
    String.raw`
const fs = require('node:fs');
const cp = require('node:child_process');
const p = require('node:path');
const root = process.env.SECURITY_TEST_ROOT;
const [tool, ...args] = process.argv.slice(2);
const name = p.basename(tool);
const file = p.join(root, 'state.json');
const state = JSON.parse(fs.readFileSync(file));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
if (name === 'apt-config') {
  if (args.join('|') !== "--format|%f%N%v%n|dump|Unattended-Upgrade::Allowed-Origins|Unattended-Upgrade::Origins-Pattern|Unattended-Upgrade::Automatic-Reboot") process.exit(98);
  process.stdout.write(fs.readFileSync(p.join(root, 'policy')));
} else if (name === 'pro') {
  if(args[0]==='version') console.log('38ubuntu0');
  else console.log(JSON.stringify({_schema_version:'v1',result:'success',data:{attributes:{unattended_upgrades_running:true,unattended_upgrades_last_run:null,unattended_upgrades_disabled_reason:null}}}));
} else if (name === 'stat') console.log('1796032800');
else if (name === 'flock') process.exit(0);
else if (name === 'base64') {
  const input = fs.readFileSync(0);
  process.stdout.write(args.includes('-d') ? Buffer.from(input.toString(), 'base64') : input.toString('base64'));
} else if (name === 'timeout') {
  if (args[1] === 'bash') { state.publisherBounded = args[0] === '40s'; save(); }
  const run=cp.spawnSync(args[1],args.slice(2),{env:process.env,encoding:'utf8'});
  if (args[1] === 'bash' && run.status === 0) {
    const updated=JSON.parse(fs.readFileSync(file));
    const report=JSON.parse(fs.readFileSync(p.join(root,'maintenance-status/status.json')));
    updated.publications=[...(updated.publications || []),report];
    fs.writeFileSync(file,JSON.stringify(updated));
  }
  process.stdout.write(run.stdout || ''); process.stderr.write(run.stderr || ''); process.exit(run.status ?? 1);
}
else if (name === 'systemctl') {
  if (args[0] === 'is-active') process.exit(1);
  if (args[0] === 'show') {
    if (args.includes('--value')) {
      if(args.includes('--property=SubState')) { console.log(state.state === 'absent' ? 'dead' : state.state); process.exit(state.state === 'absent' ? 4 : 0); }
      if(args.includes('--property=InvocationID')) console.log('job-one');
      else console.log(state.state === 'absent' ? 'not-found' : 'loaded');
      process.exit(0);
    }
    if (state.state === 'absent') { console.log('LoadState=not-found\nActiveState=inactive\nSubState=dead'); process.exit(4); }
    const active = state.state === 'failed' ? 'failed' : state.state === 'stop-sigterm' ? 'deactivating' : 'active';
    console.log('LoadState=loaded\nActiveState=' + active + '\nSubState=' + state.state + '\nInvocationID=job-one');
  } else if (args[0] === 'stop') { state.state='absent'; save(); }
  else if (args[0] !== 'reset-failed') process.exit(1);
} else if (name === 'journalctl') {
  if(args.includes('--sync')) {
    const output=p.join(root,'worker.stdout');
    if(fs.existsSync(output)) state.journal=[...(state.previousJournal || []),...fs.readFileSync(output,'utf8').split('\n').filter(line=>line.startsWith('ARGON_SECURITY_UPDATES '))];
    save();
  } else {
    if(!args.includes('--grep') || !args.includes('^ARGON_SECURITY_UPDATES ')) process.exit(98);
    process.stdout.write(state.journal.slice().reverse().join('\n'));
    if(!state.journal.length) process.exit(1);
  }
}
else if (name === 'systemd-run') {
  if (state.launchFailure) { console.error('permission denied'); process.exit(1); }
  let command = args.slice(args.indexOf('--') + 1);
  state.launches++;
  state.command = command;
  state.scriptMode = fs.statSync(command[1]).mode & 0o777;
  state.directoryMode = fs.statSync(p.dirname(command[1])).mode & 0o777;
  state.state = 'running';
  state.previousJournal = state.journal;
  save();
  if (!state.defer) {
    // Reproduce the former raw-source transport without running the removed implementation.
    if (state.rawSource) command = ['/bin/bash', '-c', fs.readFileSync(command[1], 'utf8'), '--', ...command.slice(2)];
    const expanded = command.map(arg => arg.replace(/[$][{]([A-Za-z_][A-Za-z_0-9]*)[}]/g, (_, key) => process.env[key] || ''));
    const output=p.join(root,'worker.stdout');
    const fd=fs.openSync(output,'w');
    const run = cp.spawnSync(expanded[0], expanded.slice(1), { env: {...process.env, INVOCATION_ID:'job-one'}, encoding:'utf8',stdio:['ignore',fd,'pipe'] });
    fs.closeSync(fd);
    const updated = JSON.parse(fs.readFileSync(file));
    updated.journal = [...state.previousJournal, ...fs.readFileSync(output,'utf8').split('\n').filter(line => line.startsWith('ARGON_SECURITY_UPDATES '))];
    updated.state = run.status === 0 ? 'exited' : 'failed';
    updated.stderr = run.stderr;
    fs.writeFileSync(file, JSON.stringify(updated));
  }
} else if (name === 'dpkg-query') {
  const expected = '-f=' + '$' + '{binary:Package}\\t' + '$' + '{Version}\\t' + '$' + '{db:Status-Status}\\n';
  if (!args.includes(expected)) { console.error('corrupted dpkg format'); process.exit(1); }
  console.log('example-lib\t' + state.packages + '\tinstalled\nunchanged\t2\tinstalled');
} else if (name === 'apt-get') {
  state.indexMutations = (state.indexMutations || 0) + 1;
  if (!args.includes('APT::Update::Error-Mode=any')) process.exit(98);
  save();
  if (state.indexFailure) process.exit(100);
} else if (name === 'unattended-upgrade') {
  state.packages = '2'; save();
  if (state.partialFailure) process.exit(1);
} else { console.error('unexpected tool ' + name); process.exit(99); }
`,
  );
  for (const command of [
    'apt-config',
    'pro',
    'stat',
    'flock',
    'timeout',
    'base64',
    'systemctl',
    'journalctl',
    'systemd-run',
    'dpkg-query',
    'apt-get',
    'unattended-upgrade',
  ]) {
    fs.writeFileSync(
      path.join(root, 'bin', command),
      `#!/bin/bash\nexec '${process.execPath}' '${native}' "$0" "$@"\n`,
      { mode: 0o755 },
    );
  }
  env = { ...process.env, SECURITY_TEST_ROOT: root, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function nativeState(patch?: Record<string, unknown>) {
  const file = path.join(root, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> & {
    command: string[];
    stderr?: string;
  };
  if (patch) fs.writeFileSync(file, JSON.stringify({ ...state, ...patch }));
  return state;
}

function run(mode: 'start' | 'status') {
  const publisher = path.join(root, 'server/scripts/server_status.sh');
  if (mode === 'start')
    return spawnSync('bash', ['-c', fs.readFileSync(script, 'utf8'), '--', 'start', publisher], {
      env,
      encoding: 'utf8',
    });
  const published = spawnSync('bash', [publisher], { env, encoding: 'utf8' });
  if (published.status !== 0) return published;
  try {
    const snapshot = ServerMaintenanceSnapshotSchema.parse(
      JSON.parse(fs.readFileSync(path.join(root, 'maintenance-status/status.json'), 'utf8')),
    );
    return { ...published, stdout: JSON.stringify(getSecurityUpdateStatus(snapshot.securityUpdates!)) };
  } catch (error) {
    return { ...published, status: 1, stdout: JSON.stringify({ error: String(error) }) };
  }
}

scriptTest.each(['success', 'partial failure', 'index failure'])(
  'executes the staged shell file with the default Ubuntu policy and reports %s',
  outcome => {
    nativeState({ partialFailure: outcome === 'partial failure', indexFailure: outcome === 'index failure' });
    const launched = run('start');
    expect(launched.status, launched.stderr + launched.stdout).toBe(0);
    const status = run('status');
    expect(status.status, status.stderr + status.stdout).toBe(0);
    const observed = SecurityUpdatesSchema.parse(JSON.parse(status.stdout));
    const state = nativeState();
    const publications = (state.publications as unknown[]).map(report => ServerMaintenanceSnapshotSchema.parse(report));
    const runningPublications = publications
      .filter(report => report.securityUpdates?.unit.includes('SubState=running'))
      .map(report => getSecurityUpdateStatus(report.securityUpdates!).state);
    if (outcome === 'index failure') expect(runningPublications).toEqual(['refreshing', 'failed']);
    else
      expect(runningPublications).toEqual(['refreshing', 'installing', outcome === 'success' ? 'completed' : 'failed']);
    expect(state.launches).toBe(1);
    expect(state.command[0]).toBe('/bin/bash');
    expect(state.command).not.toContain('-c');
    expect(state.scriptMode).toBe(0o600);
    expect(state.directoryMode).toBe(0o700);
    expect(fs.existsSync(state.command[1])).toBe(false);
    expect(state.publisherBounded).toBe(true);
    if (outcome === 'success') {
      expect(observed.state, state.stderr).toBe('completed');
      expect(observed.checkedAt).toBeDefined();
    } else {
      expect(observed.state).toBe('failed');
      expect(observed.checkedAt).toBeUndefined();
    }
    if (outcome === 'index failure') expect(observed.packages).toEqual([]);
    else expect(observed.packages).toEqual([{ name: 'example-lib', before: '1', after: '2' }]);
  },
);

scriptTest('reproduces default-policy rejection when the manager expands raw source arguments', () => {
  nativeState({ rawSource: true });
  expect(run('start').status).toBe(0);
  const status = SecurityUpdatesSchema.parse(JSON.parse(run('status').stdout));
  expect(status.state).toBe('failed');
  expect(status.error).toContain('policy includes other update sources');
  expect(nativeState().indexMutations).toBeUndefined();
});

scriptTest('rejects broader named origins and enabled automatic reboot before APT mutations', () => {
  const file = path.join(root, 'policy');
  const policy = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, policy + '\nunattended-upgrade::allowed-origins::custom\tUbuntu:noble-updates');
  expect(run('start').status).toBe(1);
  expect(nativeState().indexMutations).toBeUndefined();
  fs.writeFileSync(file, policy.replace('Automatic-Reboot\tfalse', 'Automatic-Reboot\ttrue'));
  expect(run('start').stdout).toContain('Automatic-Reboot');
  for (const entry of ['Allowed-Origins::empty\t', 'Origins-Pattern::\t']) {
    fs.writeFileSync(file, policy + '\nUnattended-Upgrade::' + entry);
    expect(run('start').status).toBe(1);
  }
  expect(nativeState().launches).toBe(0);
});

scriptTest('retains one invocation, refuses transitional recycling and recovers journal results after reboot', () => {
  nativeState({ defer: true });
  expect(run('start').status).toBe(0);
  expect(run('start').status).toBe(0);
  expect(nativeState().launches).toBe(1);
  nativeState({ state: 'stop-sigterm' });
  expect(run('start').status).toBe(1);
  expect(nativeState().launches).toBe(1);
  const completed = {
    state: 'completed',
    invocation: 'job-one',
    checkedAt: '2026-11-30T12:00:00Z',
    packages: [{ name: 'example-lib', before: '1', after: '2' }],
  };
  nativeState({ state: 'absent', journal: ['ARGON_SECURITY_UPDATES ' + JSON.stringify(completed)] });
  expect(JSON.parse(run('status').stdout)).toMatchObject(completed);
  nativeState({
    journal: [
      'ARGON_SECURITY_UPDATES ' + JSON.stringify(completed),
      'ARGON_SECURITY_UPDATES ' + JSON.stringify({ state: 'failed', invocation: 'job-two', packages: [] }),
    ],
  });
  expect(JSON.parse(run('status').stdout)).toMatchObject({ state: 'failed', checkedAt: completed.checkedAt });
});
