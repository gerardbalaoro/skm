import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagerItem, ManagerServices } from './services.ts';

const alpha: ManagerItem = {
  id: 'alpha',
  name: 'alpha',
  source: 'team/skills',
  status: 'tracked',
  details: ['Source: team/skills', 'Version: 2.1', 'Git ref: release'],
  names: ['alpha'],
  trackedNames: ['alpha'],
  path: '/skills/alpha',
};
const beta: ManagerItem = {
  ...alpha,
  id: 'beta',
  name: 'beta',
  details: ['Source: another/repo', 'Version: 3.0'],
  names: ['beta'],
  trackedNames: ['beta'],
};
const source: ManagerItem = {
  ...alpha,
  id: 'team/skills',
  name: 'team/skills',
  status: '2 skills',
  details: ['alpha · tracked', 'beta · tracked'],
  names: ['alpha', 'beta'],
  trackedNames: ['alpha', 'beta'],
};
type TestApp = ReturnType<typeof import('tui').createTestApp>;

let services: ManagerServices;
let disposeApp: (() => void) | undefined;

const start = async (global = false, installedCount = 2) => {
  const [{ createTestApp }, { createManagerApp }] = await Promise.all([
    import('tui'),
    import('./app.ts'),
  ]);
  const options = createManagerApp({ services, global });
  disposeApp = options.dispose;
  const app = createTestApp({ ...options, columns: 108, rows: 30 });
  await vi.waitFor(() => expect(screen(app)).toContain(`Installed · ${installedCount}`));
  return app;
};

const screen = (app: TestApp) => app.screen().join('\n');

const press = async (app: TestApp, key: string) => {
  app.press(key);
  await new Promise<void>((resolve) => setImmediate(resolve));
};

beforeEach(() => {
  services = {
    load: vi.fn().mockResolvedValue({ skills: [alpha, beta], sources: [source] }),
    discover: vi.fn().mockResolvedValue([
      {
        ...alpha,
        id: 'team/skills/pdf',
        name: 'pdf',
        status: 'available',
        names: [],
        trackedNames: [],
        install: { source: 'team/skills', name: 'pdf' },
      },
    ]),
    inspect: vi.fn().mockResolvedValue('# Alpha skill'),
    run: vi.fn(async (_action, _items, _global, onOutput) => {
      onOutput('Operation output\nDone\n');
      return 0;
    }),
  };
});
afterEach(() => {
  disposeApp?.();
  disposeApp = undefined;
  vi.restoreAllMocks();
});

const supportsTui = Number.parseInt(process.versions.node, 10) >= 24;

describe.skipIf(!supportsTui)('fullscreen manager navigation and operations', () => {
  it('hides routine tracking labels and missing metadata until full details are requested', async () => {
    const uncluttered = {
      ...alpha,
      status: 'untracked',
      summary: ['Teach a new concept.'],
      details: ['Status: untracked', 'Git ref: Not recorded', 'Location: /skills/alpha'],
    };
    services.load = vi.fn().mockResolvedValue({ skills: [uncluttered, beta], sources: [source] });
    const app = await start();
    expect(screen(app)).toContain('Teach a new concept.');
    expect(screen(app)).not.toContain('untracked');
    expect(screen(app)).not.toContain('Not recorded');
    expect(screen(app)).not.toContain('Location:');
    await press(app, 'enter');
    await vi.waitFor(() => expect(screen(app)).toContain('Show full details'));
    await press(app, 'enter');
    await vi.waitFor(() => expect(screen(app)).toContain('Git ref: Not recorded'));
  });
  it('updates details immediately when moving and retains focus across tabs', async () => {
    const app = await start();
    expect(screen(app)).toContain('Version: 2.1');
    await press(app, 'down');
    await vi.waitFor(() => expect(screen(app)).toContain('Version: 3.0'));
    await press(app, 'tab');
    await press(app, 'tab');
    expect(screen(app)).toContain('Sources · 1');
    await press(app, 'tab');
    await vi.waitFor(() => expect(screen(app)).toContain('Version: 3.0'));
    expect(services.run).not.toHaveBeenCalled();
  });
  it('preserves scroll position and batch selection across tabs and dialogs', async () => {
    const many = Array.from({ length: 30 }, (_, n) => ({
      ...alpha,
      id: `skill-${String(n).padStart(2, '0')}`,
      name: `skill-${String(n).padStart(2, '0')}`,
    }));
    services.load = vi.fn().mockResolvedValue({ skills: many, sources: [source] });
    const app = await start(false, 30);
    for (let n = 0; n < 28; n++) await press(app, 'down');
    await press(app, 'space');
    await press(app, 'up');
    await press(app, 'up');
    const leftPane = () =>
      app
        .screen()
        .map((line) => line.slice(0, 40))
        .filter((line) => line.includes('skill-'));
    const before = leftPane();
    expect(before.length).toBeGreaterThan(0);
    await press(app, 'tab');
    await press(app, 'tab');
    await press(app, 'tab');
    expect(leftPane()).toEqual(before);
    expect(screen(app)).toContain('1 selected');
    await press(app, 'enter');
    await press(app, 'escape');
    expect(leftPane()).toEqual(before);
  });
  it('adapts to terminal resize without losing the highlighted skill', async () => {
    const app = await start();
    await press(app, 'down');
    app.resize(70, 20);
    await vi.waitFor(() => expect(screen(app)).toContain('Version: 3.0'));
    app.resize(40, 20);
    await vi.waitFor(() => expect(screen(app)).toContain('Enlarge terminal'));
  });
  it('filters locally without running network operations', async () => {
    const app = await start();
    await press(app, '/');
    app.type('beta');
    await press(app, 'enter');
    expect(screen(app)).toContain('Installed · 1');
    await vi.waitFor(() => expect(screen(app)).toContain('Version: 3.0'));
    expect(services.discover).not.toHaveBeenCalled();
    expect(services.run).not.toHaveBeenCalled();
  });
  it('edits a Unicode filter without leaving a partial grapheme', async () => {
    const unicode = { ...beta, name: '技能', details: ['Localized skill'] };
    services.load = vi.fn().mockResolvedValue({ skills: [alpha, unicode], sources: [source] });
    const app = await start();
    await press(app, '/');
    app.type('技能e\u0301');
    await press(app, 'backspace');
    await press(app, 'enter');

    expect(screen(app)).toContain('Installed · 1');
    expect(screen(app)).toContain('Filter: 技能');
    expect(screen(app)).toContain('Localized skill');
  });
  it('switches scope and reloads the selected scope', async () => {
    const app = await start();
    await press(app, 'g');
    await vi.waitFor(() => expect(services.load).toHaveBeenLastCalledWith(true, undefined));
    expect(screen(app)).toContain('Global');
  });
  it('does not act on stale skills while a new scope is loading', async () => {
    services.load = vi
      .fn()
      .mockResolvedValueOnce({ skills: [alpha, beta], sources: [source] })
      .mockReturnValueOnce(new Promise(() => {}));
    const app = await start();
    await press(app, 'g');
    await press(app, 'd');
    expect(screen(app)).toContain('Global');
    expect(screen(app)).not.toContain('Confirm remove');
    expect(services.run).not.toHaveBeenCalled();
  });
  it('defaults removal confirmation to cancel', async () => {
    const app = await start(true);
    await press(app, 'd');
    expect(screen(app)).toContain('Confirm remove · Global');
    await press(app, 'enter');
    expect(services.run).not.toHaveBeenCalled();
    expect(screen(app)).toContain('Installed · 2');
  });
  it('updates a batch only after confirmation and keeps output on screen', async () => {
    const app = await start();
    await press(app, 'space');
    await press(app, 'down');
    await press(app, 'space');
    await press(app, 'u');
    expect(screen(app)).toContain('Confirm update · Project');
    expect(services.run).not.toHaveBeenCalled();
    await press(app, 'up');
    await press(app, 'enter');
    await vi.waitFor(() =>
      expect(services.run).toHaveBeenCalledWith(
        'update',
        [alpha, beta],
        false,
        expect.any(Function),
        expect.any(AbortSignal),
        expect.any(Function)
      )
    );
    expect(screen(app)).toContain('Operation output');
    await press(app, 'escape');
    await vi.waitFor(() => expect(screen(app)).toContain('Version: 3.0'));
  });
  it.each([false, true])(
    'requires an explicit audit decision and passes %s to the operation',
    async (approve) => {
      const decided = vi.fn();
      vi.mocked(services.run).mockImplementationOnce(
        async (_action, _items, _global, _output, _signal, approveAudit) => {
          decided(
            await approveAudit({
              type: 'skm:audit-request',
              id: 1,
              message: 'Install the update for alpha anyway?',
              details: 'Gen Agent Trust Hub · High risk',
            })
          );
          return 0;
        }
      );
      const app = await start();
      await press(app, 'u');
      await press(app, 'up');
      await press(app, 'enter');
      expect(screen(app)).toContain('Gen Agent Trust Hub · High risk');
      expect(decided).not.toHaveBeenCalled();
      if (approve) await press(app, 'up');
      await press(app, 'enter');
      expect(decided).toHaveBeenCalledWith(approve);
    }
  );
  it.each(['remove', 'update'] as const)(
    'runs batch %s for selections kept across filters',
    async (action) => {
      const app = await start();
      expect(screen(app)).toContain('Space select');
      await press(app, 'space');
      await press(app, '/');
      app.type('beta');
      await press(app, 'enter');
      expect(screen(app)).toContain('1 selected');
      await press(app, 'a');
      expect(screen(app)).toContain('2 selected');
      await press(app, action === 'remove' ? 'd' : 'u');
      expect(screen(app)).toContain(`Confirm ${action} · Project`);
      expect(screen(app)).toContain('alpha, beta');
      expect(services.run).not.toHaveBeenCalled();
      await press(app, 'up');
      await press(app, 'enter');
      await vi.waitFor(() =>
        expect(services.run).toHaveBeenCalledWith(
          action,
          [alpha, beta],
          false,
          expect.any(Function),
          expect.any(AbortSignal),
          expect.any(Function)
        )
      );
      await press(app, 'escape');
      expect(screen(app)).not.toContain('selected');
    }
  );
  it('toggles all visible selections and clears the entire batch', async () => {
    const app = await start();
    await press(app, 'a');
    expect(screen(app)).toContain('2 selected');
    expect(screen(app)).toContain('[x] alpha');
    expect(screen(app)).toContain('[x] beta');
    await press(app, 'a');
    expect(screen(app)).not.toContain('selected');
    await press(app, 'space');
    await press(app, '/');
    app.type('beta');
    await press(app, 'enter');
    await press(app, 'a');
    expect(screen(app)).toContain('2 selected');
    await press(app, 'a');
    expect(screen(app)).toContain('1 selected');
    await press(app, 'x');
    expect(screen(app)).not.toContain('selected');
    await press(app, 'd');
    expect(screen(app)).toContain('1 skill(s)');
    expect(screen(app)).not.toContain('alpha');
    await press(app, 'enter');
    expect(services.run).not.toHaveBeenCalled();
  });
  it('removes multiple selected source groups in one operation', async () => {
    const other = {
      ...source,
      id: 'other/repo',
      name: 'other/repo',
      names: ['gamma'],
      trackedNames: ['gamma'],
    };
    services.load = vi.fn().mockResolvedValue({ skills: [alpha, beta], sources: [source, other] });
    const app = await start(true);
    await press(app, 'tab');
    await press(app, 'tab');
    await press(app, 'a');
    await press(app, 'd');
    expect(screen(app)).toContain('3 skill(s)');
    await press(app, 'up');
    await press(app, 'enter');
    await vi.waitFor(() =>
      expect(services.run).toHaveBeenCalledWith(
        'remove',
        [source, other],
        true,
        expect.any(Function),
        expect.any(AbortSignal),
        expect.any(Function)
      )
    );
  });
  it('checks a selected source using its tracked skill names without confirmation', async () => {
    const app = await start(true);
    await press(app, 'tab');
    await press(app, 'tab');
    await press(app, 'c');
    await vi.waitFor(() =>
      expect(services.run).toHaveBeenCalledWith(
        'check',
        [source],
        true,
        expect.any(Function),
        expect.any(AbortSignal),
        expect.any(Function)
      )
    );
  });
  it('explains why a skill without a lock entry cannot be updated', async () => {
    services.load = vi.fn().mockResolvedValue({
      skills: [{ ...alpha, trackedNames: [], status: 'untracked' }, beta],
      sources: [source],
    });
    const app = await start();
    await press(app, 'c');
    expect(screen(app)).toContain('No skills lock entries');
    expect(services.run).not.toHaveBeenCalled();
  });
  it('discovers only after search submission and confirms installation', async () => {
    const app = await start();
    await press(app, 'tab');
    expect(services.discover).not.toHaveBeenCalled();
    await press(app, '/');
    app.type('pdf');
    expect(services.discover).not.toHaveBeenCalled();
    await press(app, 'enter');
    await vi.waitFor(() => expect(screen(app)).toContain('Discover · 1'));
    expect(services.discover).toHaveBeenCalledWith('pdf', expect.any(AbortSignal));
    await press(app, 'enter');
    await vi.waitFor(() => expect(screen(app)).toContain('1 selection(s) · Project'));
    await press(app, 'enter');
    await vi.waitFor(() => expect(screen(app)).toContain('Confirm install · Project'));
    expect(services.run).not.toHaveBeenCalled();
    await press(app, 'up');
    await press(app, 'enter');
    await vi.waitFor(() =>
      expect(services.run).toHaveBeenCalledWith(
        'install',
        expect.arrayContaining([expect.objectContaining({ name: 'pdf' })]),
        false,
        expect.any(Function),
        expect.any(AbortSignal),
        expect.any(Function)
      )
    );
  });
  it('keeps discovery counts and queries out of other tabs', async () => {
    services.discover = vi.fn().mockResolvedValue(
      Array.from({ length: 50 }, (_, n) => ({
        ...alpha,
        id: `result-${n}`,
        name: `Result ${n}`,
      }))
    );
    const app = await start();
    await press(app, 'tab');
    await press(app, '/');
    app.type('pdf');
    await press(app, 'enter');
    await vi.waitFor(() => expect(screen(app)).toContain('Discover · 50'));
    await press(app, 'tab');
    expect(screen(app)).toContain('Sources · 1');
    expect(screen(app)).not.toContain('50');
    expect(screen(app)).not.toContain('pdf');
    await press(app, 'tab');
    expect(screen(app)).toContain('Installed · 2');
    expect(screen(app)).not.toContain('50');
    expect(screen(app)).not.toContain('pdf');
  });
  it('does not display background discovery activity or results on Installed', async () => {
    let finish!: (items: ManagerItem[]) => void;
    services.discover = vi.fn(
      () =>
        new Promise<ManagerItem[]>((resolve) => {
          finish = resolve;
        })
    );
    const app = await start();
    await press(app, 'tab');
    await press(app, '/');
    app.type('pdf');
    await press(app, 'enter');
    await vi.waitFor(() => expect(screen(app)).toContain('Searching…'));
    await press(app, 'left');
    expect(screen(app)).toContain('Installed · 2');
    expect(screen(app)).not.toContain('Searching');
    finish(
      Array.from({ length: 50 }, (_, n) => ({ ...alpha, id: `found-${n}`, name: `Found ${n}` }))
    );
    await press(app, 'down');
    expect(screen(app)).not.toContain('50');
    await press(app, 'tab');
    await vi.waitFor(() => expect(screen(app)).toContain('Discover · 50'));
    await press(app, 'left');
    expect(screen(app)).not.toContain('50');
  });
  it('shows less common shortcuts only in the help view', async () => {
    const app = await start();
    expect(screen(app)).not.toContain('PgUp/PgDn');
    expect(screen(app)).toContain('? help');
    await press(app, '?');
    expect(screen(app)).toContain('Keyboard shortcuts');
    expect(screen(app)).toContain('PgUp/PgDn');
    await press(app, 'escape');
    expect(screen(app)).not.toContain('Keyboard shortcuts');
  });
  it('cancels a running operation with Escape', async () => {
    services.run = vi.fn(
      (_action, _items, _global, _onOutput, signal) =>
        new Promise<number>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
        )
    );
    const app = await start();
    await press(app, 'c');
    expect(screen(app)).toContain('Operation running');
    await press(app, 'escape');
    await vi.waitFor(() => expect(screen(app)).toContain('Operation cancelled.'));
  });
  it('aborts an operation and declines its pending audit when the app is disposed', async () => {
    const decide = vi.fn();
    vi.mocked(services.run).mockImplementationOnce(
      async (_action, _items, _global, _output, _signal, approveAudit) => {
        decide(
          await approveAudit({
            type: 'skm:audit-request',
            id: 1,
            message: 'Install the update for alpha anyway?',
            details: 'Gen Agent Trust Hub · High risk',
          })
        );
        return 0;
      }
    );

    const app = await start();
    await press(app, 'u');
    await press(app, 'up');
    await press(app, 'enter');
    expect(screen(app)).toContain('Gen Agent Trust Hub · High risk');

    const signal = vi.mocked(services.run).mock.calls[0]![4];
    disposeApp?.();

    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(decide).toHaveBeenCalledWith(false));
  });
  it('scrolls through wrapped paragraphs and clamps at the end of output', async () => {
    services.inspect = vi
      .fn()
      .mockResolvedValue('START ' + 'long paragraph '.repeat(300) + 'END OF DOCUMENT');
    const app = await start();
    await press(app, 'i');
    await vi.waitFor(() => expect(screen(app)).toContain('START'));
    expect(screen(app)).not.toContain('END OF DOCUMENT');
    for (let n = 0; n < 10; n++) await press(app, 'pagedown');
    expect(screen(app)).toContain('END OF DOCUMENT');
    await press(app, 'up');
    expect(screen(app)).not.toContain('END OF DOCUMENT');
  });
  it('shows the beginning of a large SKILL.md in the fullscreen result pane', async () => {
    vi.mocked(services.inspect).mockResolvedValue(
      '# Alpha skill\n' + 'Skill instructions.\n'.repeat(6_000)
    );
    const app = await start();
    await press(app, 'i');
    await vi.waitFor(() => expect(screen(app)).toContain('# Alpha skill'));
    expect(services.run).not.toHaveBeenCalled();
  });
});
