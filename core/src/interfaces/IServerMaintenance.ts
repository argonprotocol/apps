import { z } from 'zod';

export const SecurityUpdatesSchema = z.object({
  state: z.enum(['idle', 'refreshing', 'installing', 'completed', 'failed']),
  invocation: z.string().optional(),
  checkedAt: z.iso.datetime({ offset: true }).optional(),
  packages: z.array(z.object({ name: z.string(), before: z.string().nullable(), after: z.string().nullable() })),
  error: z.string().optional(),
});
export type SecurityUpdates = z.infer<typeof SecurityUpdatesSchema>;

const SecurityUpdatesObservationSchema = z.object({
  unit: z.string(),
  journal: z.string(),
  error: z.string().optional(),
});

// Canonical's u.unattended_upgrades.status.v1 response. Preserve its native field names.
const UnattendedUpgradesSchema = z
  .object({
    _schema_version: z.literal('v1'),
    result: z.literal('success'),
    data: z
      .object({
        attributes: z
          .object({
            unattended_upgrades_running: z.boolean(),
            unattended_upgrades_last_run: z.string().nullable(),
            unattended_upgrades_disabled_reason: z.object({ msg: z.string(), code: z.string() }).nullable(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

// Router's maintenance response shared with Desktop.
export const ServerMaintenanceSchema = z.object({
  osName: z.string(),
  support: z.enum(['unknown', 'supported', 'ending', 'ended']),
  standardSupportEndsAt: z.string().nullable(),
  // Native tooling can be unavailable independently of the other host facts.
  updates: UnattendedUpgradesSchema.nullable().catch(null),
  rebootRequired: z.boolean(),
  generatedAt: z.iso.datetime(),
  securityUpdates: SecurityUpdatesSchema.optional(),
  securityUpdatesError: z.string().optional(),
});

export type ServerMaintenanceStatus = z.infer<typeof ServerMaintenanceSchema>;

export function getServerOsSupport(
  os: Record<string, string | undefined>,
  ubuntuReleases: string,
): Pick<ServerMaintenanceStatus, 'osName' | 'support' | 'standardSupportEndsAt'> {
  const osName = os.PRETTY_NAME ?? 'Unknown OS';
  const [header = [], ...rows] = ubuntuReleases
    .trim()
    .split(/\r?\n/)
    .map(line => line.split(','));
  const release = rows.find(row => row[header.indexOf('series')] === os.VERSION_CODENAME);
  const standardSupportEndsAt = release?.[header.indexOf('eol-server')] || release?.[header.indexOf('eol')] || null;
  let support: ServerMaintenanceStatus['support'] = 'unknown';
  if (os.ID === 'ubuntu' && standardSupportEndsAt) {
    const remaining = Date.parse(standardSupportEndsAt) - Date.now();
    if (remaining < 0) support = 'ended';
    else if (remaining < 90 * 86400_000) support = 'ending';
    else if (Number.isFinite(remaining)) support = 'supported';
  }
  return { osName, support, standardSupportEndsAt };
}

// Raw host observations; the router interprets OS lifecycle and client support.
export const ServerMaintenanceSnapshotSchema = ServerMaintenanceSchema.pick({
  updates: true,
  rebootRequired: true,
  generatedAt: true,
}).extend({
  osRelease: z.string(),
  ubuntuReleases: z.string(),
  proVersion: z.string(),
  upgradeStamp: z.string().optional(),
  securityUpdates: SecurityUpdatesObservationSchema.optional(),
});

export function getSecurityUpdateStatus(
  observation: z.infer<typeof SecurityUpdatesObservationSchema>,
): SecurityUpdates {
  if (observation.error) throw new Error(observation.error);
  const unit = Object.fromEntries(
    observation.unit
      .trim()
      .split('\n')
      .map(line => line.split('=')),
  );
  const invocation = unit.InvocationID;
  if (unit.LoadState !== 'not-found' && !invocation) {
    throw new Error('Could not read the security update service. Retry Report.');
  }

  const prefix = 'ARGON_SECURITY_UPDATES ';
  const entries = observation.journal
    .split('\n')
    .filter(line => line.startsWith(prefix))
    .map(line => SecurityUpdatesSchema.parse(JSON.parse(line.slice(prefix.length))));
  const checkedAt = entries.find(entry => entry.state === 'completed' && entry.checkedAt)?.checkedAt;
  let status: SecurityUpdates;
  if (unit.LoadState === 'not-found') {
    const previous = entries[0];
    if (!previous) status = { state: 'idle', packages: [] };
    else if (previous.state === 'completed' || previous.state === 'failed') status = previous;
    else
      status = {
        state: 'failed',
        packages: [],
        error: 'The server restarted before security updates finished. Check the update logs before retrying.',
      };
  } else {
    const latest = entries.find(entry => entry.invocation === invocation);
    const running =
      ['active', 'activating'].includes(unit.ActiveState) &&
      ['start-pre', 'start', 'running', 'start-post'].includes(unit.SubState);
    const stopped =
      (unit.ActiveState === 'active' && unit.SubState === 'exited') ||
      (unit.ActiveState === 'inactive' && unit.SubState === 'dead') ||
      (unit.ActiveState === 'failed' && unit.SubState === 'failed');
    if (!running && !stopped) throw new Error('Security update service is still transitioning. Retry Report.');
    if (latest?.state === 'completed' || latest?.state === 'failed') status = latest;
    else if (running && (latest?.state === 'refreshing' || latest?.state === 'installing')) status = latest;
    else if (running) status = { state: 'refreshing', packages: [] };
    else
      status = {
        state: 'failed',
        packages: [],
        error: 'Security update results are unavailable. Check the update logs before trying again.',
      };
    status = { ...status, invocation };
  }
  if (checkedAt) status.checkedAt = checkedAt;
  return status;
}
