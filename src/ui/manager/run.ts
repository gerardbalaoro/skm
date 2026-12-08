import type { AgentType } from '../../types.ts';

export async function runManager(
  global: boolean,
  agentFilter?: AgentType[],
  noConfig?: boolean
): Promise<void> {
  const [{ render }, { createElement }, { ManagerApp }, { createManagerServices }] =
    await Promise.all([
      import('ink'),
      import('react'),
      import('./app.ts'),
      import('./services.ts'),
    ]);
  const app = render(
    createElement(ManagerApp, {
      services: createManagerServices(process.argv[1]!, noConfig),
      global,
      agentFilter,
    }),
    { interactive: true, alternateScreen: true, exitOnCtrlC: false, patchConsole: false }
  );
  try {
    await app.waitUntilExit();
  } finally {
    app.unmount();
  }
}
