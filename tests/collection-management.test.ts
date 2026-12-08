import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { runCli } from '../src/utils/test-utils.ts';
import { computeSkillFolderHash } from '../src/skills/hash.ts';

describe('collection management', { timeout: 30_000 }, () => {
  let root: string;
  let project: string;
  let repo: string;
  let home: string;
  let env: Record<string, string>;
  const skill = (name: string) => `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`;
  function git(...args: string[]) {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  const cli = (args: string[]) => runCli(args, project, env);
  const lock = () => JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf8'));
  const globalLockPath = () => join(home, '.local', 'state', 'skills', '.skill-lock.json');
  function deleteUpstream() {
    rmSync(join(repo, 'alpha'), { recursive: true });
    git('add', '-A');
    git('commit', '-qm', 'delete alpha');
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-fork-'));
    project = join(root, 'project');
    repo = join(root, 'repo');
    home = join(root, 'home');
    env = { HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(home, '.local', 'state') };
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(project, { recursive: true });
    for (const name of ['alpha', 'beta']) {
      mkdirSync(join(repo, name), { recursive: true });
      writeFileSync(join(repo, name, 'SKILL.md'), skill(name));
    }
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'initial');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('restores global inventory without changing the project lock', () => {
    mkdirSync(join(home, '.local', 'state', 'skills'), { recursive: true });
    writeFileSync(
      globalLockPath(),
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            source: join(repo, 'alpha'),
            sourceType: 'local',
            sourceUrl: join(repo, 'alpha'),
            skillFolderHash: 'x',
            installedAt: '2026-01-01',
            updatedAt: '2026-01-01',
          },
        },
      })
    );
    const before = readFileSync(globalLockPath(), 'utf8');
    expect(cli(['install', '-g', '--dry-run']).stdout).toContain('Would restore alpha');
    expect(readFileSync(globalLockPath(), 'utf8')).toBe(before);
    expect(existsSync(join(home, '.agents', 'skills', 'alpha'))).toBe(false);
    const result = cli(['install', '-g']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(join(home, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(project, 'skills-lock.json'))).toBe(false);
    expect(JSON.parse(readFileSync(globalLockPath(), 'utf8')).version).toBe(3);
  });
  it('previews deletions, then removes only the deleted tracked skill', () => {
    expect(cli(['add', pathToFileURL(repo).href, '-a', 'universal', '-y']).exitCode).toBe(0);
    deleteUpstream();
    const before = readFileSync(join(project, 'skills-lock.json'), 'utf8');
    expect(cli(['prune', '--dry-run']).stdout).toContain('Would prune alpha');
    expect(readFileSync(join(project, 'skills-lock.json'), 'utf8')).toBe(before);
    expect(cli(['prune', '-y']).exitCode).toBe(0);
    expect(lock().skills.alpha).toBeUndefined();
    expect(lock().skills.beta).toBeDefined();
    expect(existsSync(join(project, '.agents', 'skills', 'alpha'))).toBe(false);
  });
  it('retains local edits, including agent-specific copies', () => {
    expect(
      cli(['add', pathToFileURL(repo).href, '-s', 'alpha', '-a', 'claude-code', '-y']).exitCode
    ).toBe(0);
    writeFileSync(
      join(project, '.claude', 'skills', 'alpha', 'SKILL.md'),
      skill('alpha') + 'local edits'
    );
    deleteUpstream();
    expect(cli(['prune', '--dry-run']).stdout).toContain('Would retain alpha');
    expect(cli(['prune', '-y']).stderr).toContain('it has local changes');
    expect(lock().skills.alpha).toBeDefined();
  });
  it('retains moved skills and malformed upstream files', () => {
    expect(cli(['add', pathToFileURL(repo).href, '-a', 'universal', '-y']).exitCode).toBe(0);
    git('mv', 'alpha', 'moved');
    git('commit', '-qm', 'move');
    expect(cli(['prune', '-y']).exitCode).toBe(0);
    expect(lock().skills.alpha).toBeDefined();
    writeFileSync(join(repo, 'moved', 'SKILL.md'), 'invalid frontmatter');
    git('add', '.');
    git('commit', '-qm', 'malformed');
    expect(cli(['prune', '-y']).stderr).toContain('could not be discovered');
    expect(lock().skills.alpha).toBeDefined();
  });
  it('retains skills when their repository is unavailable', () => {
    expect(cli(['add', pathToFileURL(repo).href, '-a', 'universal', '-y']).exitCode).toBe(0);
    rmSync(repo, { recursive: true });
    expect(cli(['prune', '-y']).exitCode).toBe(1);
    expect(lock().skills.alpha).toBeDefined();
  });
  it('prune leaves untracked content and skills outside the name filter intact', () => {
    expect(cli(['add', pathToFileURL(repo).href, '-a', 'universal', '-y']).exitCode).toBe(0);
    const personal = join(project, '.agents', 'skills', 'personal');
    mkdirSync(personal, { recursive: true });
    writeFileSync(join(personal, 'SKILL.md'), skill('personal'));
    deleteUpstream();
    expect(cli(['prune', 'beta', '-y']).exitCode).toBe(0);
    expect(lock().skills.alpha).toBeDefined();
    expect(cli(['prune', '-y']).exitCode).toBe(0);
    expect(lock().skills.alpha).toBeUndefined();
    expect(existsSync(join(personal, 'SKILL.md'))).toBe(true);
  });
  it('global prune retains unverified local content with -y', () => {
    mkdirSync(join(home, '.local', 'state', 'skills'), { recursive: true });
    const installed = join(home, '.agents', 'skills', 'alpha');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'SKILL.md'), skill('alpha'));
    writeFileSync(
      globalLockPath(),
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            source: pathToFileURL(repo).href,
            sourceType: 'git',
            sourceUrl: pathToFileURL(repo).href,
            skillPath: 'alpha/SKILL.md',
            skillFolderHash: 'a'.repeat(40),
          },
        },
      })
    );
    deleteUpstream();
    const result = cli(['prune', '-g', '-y']);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('local changes cannot be verified');
    expect(existsSync(join(installed, 'SKILL.md'))).toBe(true);
    expect(JSON.parse(readFileSync(globalLockPath(), 'utf8')).skills.alpha).toBeDefined();
  });

  it('global prune removes a verified deleted skill', async () => {
    mkdirSync(join(home, '.local', 'state', 'skills'), { recursive: true });
    const installed = join(home, '.agents', 'skills', 'alpha');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'SKILL.md'), skill('alpha'));
    const source = pathToFileURL(repo).href;
    writeFileSync(
      globalLockPath(),
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            source,
            sourceType: 'git',
            sourceUrl: source,
            skillPath: 'alpha/SKILL.md',
            skillFolderHash: await computeSkillFolderHash(installed),
          },
        },
      })
    );
    deleteUpstream();
    expect(cli(['prune', '-g', '--dry-run']).stdout).toContain('Would prune alpha (verified)');
    expect(existsSync(join(installed, 'SKILL.md'))).toBe(true);
    const result = cli(['prune', '-g', '-y']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(installed)).toBe(false);
    expect(JSON.parse(readFileSync(globalLockPath(), 'utf8')).skills.alpha).toBeUndefined();
  });
  it('global restore leaves existing agent copies and their local edits intact', () => {
    expect(
      cli(['add', join(repo, 'alpha'), '-s', 'alpha', '-a', 'claude-code', '-g', '--copy', '-y'])
        .exitCode
    ).toBe(0);
    const installed = join(home, '.claude', 'skills', 'alpha', 'SKILL.md');
    writeFileSync(installed, skill('alpha') + 'local changes');
    expect(cli(['install', '-g']).exitCode).toBe(0);
    expect(readFileSync(installed, 'utf8')).toContain('local changes');
    const result = cli(['install', '-g', '--force', '--agent', 'claude-code']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('Restoring alpha');
    expect(readFileSync(installed, 'utf8')).toBe(skill('alpha'));
  });
  it('restores the recorded path when a Git source has duplicate skill names', () => {
    mkdirSync(join(repo, 'mirror'), { recursive: true });
    writeFileSync(join(repo, 'mirror', 'SKILL.md'), skill('alpha') + 'mirror content');
    git('add', '.');
    git('commit', '-qm', 'mirror');
    mkdirSync(join(home, '.local', 'state', 'skills'), { recursive: true });
    writeFileSync(
      globalLockPath(),
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            source: pathToFileURL(repo).href,
            sourceType: 'git',
            sourceUrl: pathToFileURL(repo).href,
            skillPath: 'mirror/SKILL.md',
            commit: git('rev-parse', 'HEAD').trim(),
            skillFolderHash: 'x',
          },
        },
      })
    );
    const result = cli(['install', '-g']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf8')).toContain(
      'mirror content'
    );
  });
  it('restores a renamed global skill at its pinned commit after upstream deletion', () => {
    const pinned = git('rev-parse', 'HEAD').trim();
    const ref = git('branch', '--show-current').trim();
    const url = 'https://git.example.test/owner/skills.git';
    Object.assign(env, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(repo).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: url,
    });
    const added = cli([
      'add',
      `${url}#${ref}`,
      '-s',
      'alpha',
      '--rename',
      'review',
      '-a',
      'universal',
      '-g',
      '-y',
    ]);
    expect(added.exitCode, added.stderr).toBe(0);
    const before = JSON.parse(readFileSync(globalLockPath(), 'utf8')).skills.review;
    expect(before).toMatchObject({ commit: pinned, skillName: 'alpha', ref });
    rmSync(join(home, '.agents', 'skills', 'review'), { recursive: true });
    deleteUpstream();
    const restored = cli(['install', '-g']);
    expect(restored.exitCode, restored.stderr).toBe(0);
    expect(readFileSync(join(home, '.agents', 'skills', 'review', 'SKILL.md'), 'utf8')).toContain(
      'name: review'
    );
    const after = JSON.parse(readFileSync(globalLockPath(), 'utf8')).skills.review;
    expect(after).toMatchObject({ commit: pinned, skillName: 'alpha', ref });
    expect(JSON.parse(readFileSync(globalLockPath(), 'utf8')).skills.alpha).toBeUndefined();
  });
  it('prune retains a renamed skill that moved upstream', () => {
    expect(
      cli([
        'add',
        pathToFileURL(repo).href,
        '-s',
        'alpha',
        '--rename',
        'review',
        '-a',
        'universal',
        '-y',
      ]).exitCode
    ).toBe(0);
    git('mv', 'alpha', 'moved');
    git('commit', '-qm', 'move alpha');
    const result = cli(['prune', '-y']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(lock().skills.review).toBeDefined();
    expect(existsSync(join(project, '.agents', 'skills', 'review', 'SKILL.md'))).toBe(true);
  });
  it('prune retains linked content that is not covered by the content hash', () => {
    expect(
      cli(['add', pathToFileURL(repo).href, '-s', 'alpha', '-a', 'universal', '-y']).exitCode
    ).toBe(0);
    writeFileSync(join(root, 'personal.txt'), 'user content');
    symlinkSync(
      join(root, 'personal.txt'),
      join(project, '.agents', 'skills', 'alpha', 'personal.txt')
    );
    deleteUpstream();
    expect(cli(['prune', '-y']).stderr).toContain('it has local changes or cannot be verified');
    expect(lock().skills.alpha).toBeDefined();
  });
  it('named update stays in project scope unless -g is passed', () => {
    mkdirSync(join(home, '.local', 'state', 'skills'), { recursive: true });
    writeFileSync(
      globalLockPath(),
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            source: 'example/absent',
            sourceType: 'github',
            sourceUrl: 'https://github.com/example/absent',
            skillPath: 'SKILL.md',
            skillFolderHash: 'x',
          },
        },
      })
    );
    const result = cli(['update', 'alpha', '-y']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('No installed skills found matching');
    expect(result.stdout).not.toContain('Fetching');
  });
});
