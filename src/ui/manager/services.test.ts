import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  managerCommand,
  runManagerCommand,
  discoverManagerSkills,
  type ManagerItem,
} from './services.ts';
const item: ManagerItem = {
  id: 'alpha',
  name: 'alpha',
  source: 'team/skills',
  status: 'tracked',
  details: [],
  names: ['alpha'],
  trackedNames: ['alpha'],
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe('fullscreen manager operation interface', () => {
  it('keeps source actions scoped and skill names literal', () => {
    const group = { ...item, names: ['--all', 'beta'], trackedNames: ['--all', 'beta'] };
    expect(managerCommand('update', [group], false)).toEqual([
      'update',
      '-p',
      '-y',
      '--',
      '--all',
      'beta',
    ]);
    expect(managerCommand('remove', [group], true)).toEqual([
      'remove',
      '-g',
      '-y',
      '--',
      '--all',
      'beta',
    ]);
    expect(managerCommand('check', [item], true)).toEqual(['check', '-g', '-y', '--', 'alpha']);
  });
  it('requires lock ownership for update but permits explicit untracked removal', () => {
    const external = { ...item, trackedNames: [] };
    expect(() => managerCommand('update', [external], true)).toThrow('No selected skills');
    expect(managerCommand('remove', [external], true)).toEqual([
      'remove',
      '-g',
      '-y',
      '--',
      'alpha',
    ]);
  });
  it('installs exactly the chosen source and skill', () => {
    expect(
      managerCommand(
        'install',
        [{ ...item, install: { source: 'team/skills', name: '--odd' } }],
        false
      )
    ).toEqual(['add', '-p', '-y', '--skill=--odd', '--', 'https://github.com/team/skills']);
  });
  it('applies the chosen scope and config opt-out to every child', () => {
    expect(managerCommand('remove', [item], false, true)).toEqual([
      'remove',
      '-p',
      '-y',
      '--no-config',
      '--',
      'alpha',
    ]);
  });
  it('runs the existing CLI without a shell and captures both output streams', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-manager-operation-'));
    try {
      const cli = join(root, 'cli.mjs');
      await writeFile(
        cli,
        'console.log(JSON.stringify(process.argv.slice(2))); console.error("stderr result"); process.exitCode=3;'
      );
      const output: string[] = [];
      expect(
        await runManagerCommand(
          cli,
          ['check', '--', '$(not-a-command)'],
          (text) => output.push(text),
          new AbortController().signal
        )
      ).toBe(3);
      expect(output.join('')).toContain('$(not-a-command)');
      expect(output.join('')).toContain('stderr result');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('cancels a subprocess when the session aborts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-manager-cancel-'));
    try {
      const cli = join(root, 'cli.mjs');
      await writeFile(cli, 'console.log("ready"); setInterval(()=>{},1000);');
      const abort = new AbortController();
      const job = runManagerCommand(cli, [], () => abort.abort(), abort.signal);
      await expect(job).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it.each([false, true])('returns the audit decision %s to the child', async (approved) => {
    const root = await mkdtemp(join(tmpdir(), 'skills-manager-audit-'));
    try {
      const cli = join(root, 'cli.mjs');
      await writeFile(
        cli,
        `import { requestManagerAuditApproval } from ${JSON.stringify(new URL('./audit.ts', import.meta.url).href)};
        const approved = await requestManagerAuditApproval(() => ({ message: 'Continue?', details: 'Review finding' }));
        process.exitCode = approved ? 0 : 4;`
      );
      const approve = vi.fn().mockResolvedValue(approved);
      const code = await runManagerCommand(
        cli,
        [],
        () => {},
        new AbortController().signal,
        approve
      );
      expect(code).toBe(approved ? 0 : 4);
      expect(approve).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Continue?',
          details: 'Review finding',
        })
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('declines an audit when the child loses its approval channel', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-manager-audit-'));
    try {
      const cli = join(root, 'cli.mjs');
      await writeFile(
        cli,
        `import { requestManagerAuditApproval } from ${JSON.stringify(new URL('./audit.ts', import.meta.url).href)};
        setImmediate(() => process.disconnect());
        const approved = await requestManagerAuditApproval(() => ({ message: 'Continue?', details: 'Review finding' }));
        process.exitCode = approved ? 0 : 4;`
      );
      const approve = () => new Promise<boolean>(() => {});
      const code = await runManagerCommand(
        cli,
        [],
        () => {},
        new AbortController().signal,
        approve
      );
      expect(code).toBe(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('uses cancellable search and preserves exact result source', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        skills: [{ id: 'team/skills/pdf', name: 'PDF', source: 'team/skills', installs: 12 }],
      }),
    });
    vi.stubGlobal('fetch', fetch);
    const result = await discoverManagerSkills('pdf tools', new AbortController().signal);
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/search?q=pdf+tools'),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(result[0]?.install).toEqual({ source: 'team/skills', name: 'pdf' });
  });
  it('keeps exact discovery hits when skills.sh omits their slug', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          skills: [
            { id: '', name: 'pdf', source: 'team/skills' },
            { id: 'team/skills/*', name: '*', source: 'team/skills' },
          ],
        }),
      })
    );
    const result = await discoverManagerSkills('pdf', new AbortController().signal);
    expect(result.map((item) => item.install)).toEqual([{ source: 'team/skills', name: 'pdf' }]);
  });
  it('reports HTTP search failures instead of presenting an empty successful search', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }));
    await expect(discoverManagerSkills('pdf', new AbortController().signal)).rejects.toThrow(
      'Could not search for skills: HTTP 503'
    );
  });
});
