import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as tar from 'tar';
import { describe, expect, inject, it } from 'vitest';
import { Sandbox, entries, exec } from './sandbox.ts';
import { cleanEnv } from './env.ts';

const repoPkg = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8')
) as {
  name: string;
  version: string;
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
};

describe('packed package', () => {
  const modules = join(inject('installDir'), 'node_modules');
  const installedManifest = JSON.parse(
    readFileSync(join(modules, inject('packageName'), 'package.json'), 'utf8')
  ) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  const hasTui = Boolean(
    installedManifest.optionalDependencies?.tui ?? installedManifest.dependencies?.tui
  );

  it.skipIf(!inject('tarball'))('ships only the published files', async () => {
    const files: string[] = [];
    await tar.t({ file: inject('tarball')!, onReadEntry: (e) => files.push(e.path) });

    expect(files).toContain('package/package.json');
    expect(files).toContain('package/bin/cli.mjs');
    expect(files).toContain('package/dist/cli.mjs');
    expect(files).toContain('package/README.md');
    expect(files).toContain('package/ThirdPartyNoticeText.txt');
    if (!process.env.SKILLS_E2E_PACKAGE) {
      expect(files).toContain('package/schema/config.json');
      expect(files).toContain('package/CHANGELOG.md');
    }
    // No sources, tests, or repo tooling leak into the tarball.
    const leaked = files.filter((f) =>
      /^package\/(src|tests|e2e|scripts|node_modules|\.github|\.automations|\.vc)\//.test(f)
    );
    expect(leaked).toEqual([]);
    expect(files.filter((f) => f.endsWith('.ts') && !f.endsWith('.d.mts'))).toEqual([]);
  });

  it('installs only runtime dependencies', () => {
    const installed = entries(modules);
    if (!process.env.SKILLS_E2E_PACKAGE) {
      expect(installedManifest.dependencies).toEqual(repoPkg.dependencies);
      expect(installedManifest.optionalDependencies).toEqual(repoPkg.optionalDependencies);
      for (const oldRenderer of ['ink', '@inkjs', 'ink-select-input', 'react']) {
        expect(installed).not.toContain(oldRenderer);
      }
    }
    for (const dep of Object.keys(installedManifest.dependencies ?? {})) {
      expect(existsSync(join(modules, dep, 'package.json')), dep).toBe(true);
    }
    // Bundled libraries must not be needed at runtime.
    for (const bundled of ['@clack', 'picocolors', 'simple-git', 'xdg-basedir', 'vitest']) {
      expect(installed).not.toContain(bundled);
    }
  });

  it.skipIf(Boolean(process.env.SKILLS_E2E_PACKAGE) && !hasTui)(
    'loads the fullscreen manager on a supported Node.js version',
    async () => {
      const manifest = JSON.stringify(`${inject('packageName')}/package.json`);
      const script = [
        "import assert from 'node:assert/strict';",
        "import { dirname, join } from 'node:path';",
        "import { fileURLToPath, pathToFileURL } from 'node:url';",
        `const root = dirname(fileURLToPath(import.meta.resolve(${manifest})));`,
        "const loadChunk = (name) => import(pathToFileURL(join(root, 'dist/_chunks', name)).href);",
        "const { runManager } = await loadChunk('run.mjs');",
        "assert.equal(typeof runManager, 'function');",
        "if (Number(process.versions.node.split('.')[0]) < 24) {",
        '  await assert.rejects(runManager(false), /Interactive list requires Node.js 24/);',
        '} else {',
        "  process.env.TERM = 'DUMB';",
        '  await assert.rejects(runManager(false), /terminal with screen controls/);',
        "  const { createManagerApp } = await loadChunk('app.mjs');",
        "  assert.equal(typeof createManagerApp, 'function');",
        "  assert.equal(typeof (await import('tui')).runApp, 'function');",
        '}',
      ].join('\n');
      await exec(process.execPath, ['--input-type=module', '-e', script], {
        cwd: inject('installDir'),
        env: cleanEnv(),
      });
    }
  );

  it('exposes the programmatic API through the exports map', async () => {
    const script = [
      `const api = await import(${JSON.stringify(inject('packageName'))});`,
      'console.log(JSON.stringify({',
      '  exports: Object.keys(api).sort(),',
      "  agent: api.getSupportedAgents().some((a) => a.id === 'claude-code'),",
      '}));',
    ].join('\n');
    const result = await exec(process.execPath, ['--input-type=module', '-e', script], {
      cwd: inject('installDir'),
      env: cleanEnv(),
    });
    const { exports, agent } = JSON.parse(result.stdout) as { exports: string[]; agent: boolean };
    expect(exports).toContain('installSkills');
    expect(exports).toContain('diagnostics');
    expect(exports).toContain('isDiagnostic');
    expect(agent).toBe(true);
  });

  for (const bin of ['skm', 'skills']) {
    it.skipIf(bin === 'skm' && inject('packageName') !== repoPkg.name)(
      `runs through the ${bin} npm bin shim`,
      async () => {
        const shim = join(
          inject('installDir'),
          'node_modules',
          '.bin',
          process.platform === 'win32' ? `${bin}.cmd` : bin
        );
        const result = await exec(shim, ['--version'], { env: cleanEnv() });
        if (!process.env.SKILLS_E2E_PACKAGE) expect(result.stdout.trim()).toBe(repoPkg.version);
        else expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
      }
    );
  }

  it('resolves and runs the CLI through its legacy package subpath', async () => {
    const bin = JSON.stringify(`${inject('packageName')}/bin/cli.mjs`);
    const resolved = await exec(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { fileURLToPath } from 'node:url'; console.log(fileURLToPath(import.meta.resolve(${bin})));`,
      ],
      { cwd: inject('installDir'), env: cleanEnv() }
    );
    const result = await exec(process.execPath, [resolved.stdout.trim(), '--help'], {
      env: cleanEnv(),
    });
    expect(result.output).toMatch(/Usage: (skills|skm) <command> \[options\]/);
  });

  it('prints help and the banner', async () => {
    const sandbox = await Sandbox.create('help');
    const help = await sandbox.skills(['--help']);
    expect(help.output).toMatch(/Usage: (skills|skm) <command> \[options\]/);
    expect(help.output).toContain('add <package>');

    const banner = await sandbox.skills([]);
    expect(banner.output).toContain(`npx ${inject('packageName')} add`);
  });

  it('lists nothing in a fresh project and home', async () => {
    const sandbox = await Sandbox.create('empty');
    expect(await sandbox.skillsJson(['ls'])).toEqual([]);
    expect(await sandbox.skillsJson(['ls', '-g'])).toEqual([]);
  });

  it('scaffolds a skill with init', async () => {
    const sandbox = await Sandbox.create('init');
    await sandbox.skills(['init', 'my-skill']);
    const body = readFileSync(sandbox.path('my-skill', 'SKILL.md'), 'utf8');
    expect(body).toMatch(/^name: my-skill$/m);
  });
});
