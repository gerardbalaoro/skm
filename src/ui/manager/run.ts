import { diagnostics } from '../../diagnostics.ts';
import type { AgentType } from '../../types.ts';
import { colorEnabled } from '../color.ts';

async function loadRenderer() {
  try {
    return await import('tui');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') {
      throw diagnostics.SKILLS_MANAGEMENT_FAILED({
        reason:
          'Interactive list requires the optional dependency tui. Reinstall @gblab/skm with optional dependencies enabled.',
      });
    }
    throw error;
  }
}

export async function runManager(
  global: boolean,
  agentFilter?: AgentType[],
  noConfig?: boolean
): Promise<void> {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    throw diagnostics.SKILLS_MANAGEMENT_FAILED({
      reason: 'Interactive list requires Node.js 24 or later. Run skills list for a plain list.',
    });
  }

  if (process.env.TERM?.toLowerCase() === 'dumb') {
    throw diagnostics.SKILLS_MANAGEMENT_FAILED({
      reason:
        'Interactive list requires a terminal with screen controls. Run skills list for a plain list.',
    });
  }

  const { runApp } = await loadRenderer();
  const [{ createManagerApp }, { createManagerServices }] = await Promise.all([
    import('./app.ts'),
    import('./services.ts'),
  ]);
  let app: ReturnType<typeof runApp> | undefined;
  const manager = createManagerApp({
    services: createManagerServices(process.argv[1]!, noConfig),
    global,
    agentFilter,
    onExit: () => app?.stop(),
  });
  try {
    app = runApp({
      view: manager.view,
      keys: manager.keys,
      colors: colorEnabled ? undefined : 'none',
      onSignal: () => manager.dispose(),
    });
    const code = await app.done();
    if (code !== 0) process.exitCode = code;
  } finally {
    manager.dispose();
  }
}
