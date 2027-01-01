import { describe, it } from 'vitest';
import { FlowSession } from '../FlowSession.ts';

const skipE2E = Boolean(JSON.parse(process.env.SKIP_E2E ?? '0'));

describe.skipIf(skipE2E)('Startup mnemonic recovery', () => {
  it('restores the original signing account after its wallet file is missing', async () => {
    const session = await FlowSession.start({
      useTestNetwork: true,
      autoEnableOperations: false,
      sessionName: 'mnemonic-recovery',
      appLogsMode: 'quiet',
    });
    try {
      await session.run('App.flow.mnemonicRecovery');
    } finally {
      await session.close();
    }
  });
});
