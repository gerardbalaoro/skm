import { lstat, readdir, realpath } from 'fs/promises';
import { dirname, join, parse, relative, sep } from 'path';
import { isDeepStrictEqual } from 'util';
import * as p from '@clack/prompts';
import { agents } from '../../agents/definitions.ts';
import { getCanonicalPath, getInstallPath, hasDirectorySymlink } from '../../agents/installer.ts';
import type { SkillsConfig } from '../../api/types.ts';
import { diagnostics, formatError } from '../../diagnostics.ts';
import { readSkillLock, type SkillLockEntry } from '../../lock/global.ts';
import { readLocalLock } from '../../lock/local.ts';
import { discoverSkills } from '../../skills/discovery.ts';
import { computeSkillFolderHash, isExcluded } from '../../skills/hash.ts';
import { sanitizeMetadata, sanitizeName } from '../../skills/sanitize.ts';
import { cloneRepo, cleanupTempDir } from '../../sources/git.ts';
import type { AgentType } from '../../types.ts';
import { verifyCliArgs } from '../args.ts';
import { removeCommand } from '../remove.ts';
import { pruneSkipReason, upstreamPathIsMissing, type PruneLockEntry } from './prune.ts';
import { resolveSkillLocations } from './relocation.ts';
import { buildLocalCloneSource } from './source.ts';

type LockedSkill = PruneLockEntry & Pick<SkillLockEntry, 'source'>;
type GlobalCopyState = 'clean' | 'unknown' | 'edited' | 'unsafe';

function report(reason: string): void {
  console.error(formatError(diagnostics.SKILLS_MANAGEMENT_FAILED({ reason })));
}

/** A malformed, linked, or undiscovered SKILL.md may be the missing skill. */
async function* skillFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* skillFiles(path);
    else if (entry.name === 'SKILL.md') yield path;
  }
}

/** The global lock hash can omit content. Preserve copies with such content. */
async function hasUnhashedContent(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (isExcluded(entry.name, entry.isDirectory())) return true;
    if (entry.isDirectory()) {
      if (await hasUnhashedContent(join(dir, entry.name))) return true;
    } else if (!entry.isFile()) {
      return true;
    }
  }
  return false;
}

async function globalCopyState(name: string, entry: SkillLockEntry): Promise<GlobalCopyState> {
  const currentLock = (await readSkillLock()).skills;
  const folder = sanitizeName(name);
  if (
    !isDeepStrictEqual(entry, currentLock[name]) ||
    Object.keys(currentLock).some((key) => key !== name && sanitizeName(key) === folder)
  ) {
    return 'unsafe';
  }
  const canonical = getCanonicalPath(name, { global: true });
  const paths = new Set([canonical]);
  for (const [agent, { globalSkillsDir }] of Object.entries(agents)) {
    if (!globalSkillsDir) continue;
    paths.add(getInstallPath(name, agent as AgentType, { global: true }));
    paths.add(join(globalSkillsDir, folder));
  }
  let unknown = false;
  let edited = false;
  for (const path of paths) {
    try {
      const stats = await lstat(path);
      const parent = dirname(path);
      if (
        (await hasDirectorySymlink(parent, parse(parent).root)) &&
        (path === canonical ||
          (await realpath(parent)) !== (await realpath(dirname(canonical)).catch(() => null)))
      ) {
        return 'unsafe';
      }
      if (stats.isSymbolicLink()) {
        if (
          path === canonical ||
          (await realpath(path)) !== (await realpath(canonical).catch(() => null))
        ) {
          return 'unsafe';
        }
        continue;
      }
      if (!stats.isDirectory()) return 'unsafe';
      if (await hasUnhashedContent(path)) {
        unknown = true;
        continue;
      }
      if (!/^[a-f0-9]{64}$/i.test(entry.skillFolderHash)) {
        unknown = true;
      } else if ((await computeSkillFolderHash(path)) !== entry.skillFolderHash.toLowerCase()) {
        edited = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unsafe';
    }
  }
  return edited ? 'edited' : unknown ? 'unknown' : 'clean';
}

/** Preview or remove upstream deletions without updating any other skills. */
export async function runPrune(args: string[], config?: SkillsConfig): Promise<void> {
  const { values, positionals } = verifyCliArgs(args, {
    global: { type: 'boolean', short: 'g' },
    project: { type: 'boolean', short: 'p' },
    'dry-run': { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
    'no-config': { type: 'boolean' },
    'no-telemetry': { type: 'boolean' },
  });
  const global = values.global ?? false;
  const dryRun = values['dry-run'] ?? false;
  if (global && values.project) {
    throw diagnostics.SKILLS_MANAGEMENT_FAILED({
      reason: 'Prune accepts one scope at a time. Choose -g or -p.',
    });
  }
  const globalLock = global ? (await readSkillLock()).skills : undefined;
  const lock: Record<string, LockedSkill> =
    globalLock ?? (await readLocalLock(undefined, { persistMigration: false })).skills;
  const groups = new Map<string, { url: string; ref?: string; names: string[] }>();
  for (const [name, entry] of Object.entries(lock)) {
    if (positionals.length && !positionals.includes(name)) continue;
    if (
      name === '*' ||
      !['github', 'gitlab', 'git'].includes(entry.sourceType ?? '') ||
      !entry.skillPath
    ) {
      console.log(`Retaining ${sanitizeMetadata(name)}. The source cannot prove deletion.`);
      continue;
    }
    const url = buildLocalCloneSource(entry);
    if (!url) {
      report(`Retaining ${sanitizeMetadata(name)}. The lock has no usable source URL.`);
      continue;
    }
    const key = JSON.stringify([url, entry.ref]);
    const group = groups.get(key) ?? { url, ref: entry.ref, names: [] };
    group.names.push(name);
    groups.set(key, group);
  }

  const canPrompt = !values.yes && Boolean(process.stdin.isTTY);
  let candidates = 0;
  for (const { url, ref, names } of groups.values()) {
    let checkout: string | undefined;
    try {
      checkout = await cloneRepo(url, ref);
      const root = await realpath(checkout);
      const discovered = await discoverSkills(root, undefined, {
        fullDepth: true,
        includeDuplicateNames: true,
        includeInternal: true,
        knownSkillDirs: names.map((name) => dirname(lock[name]!.skillPath!)),
      });
      const paths = new Set(discovered.map((skill) => join(skill.path, 'SKILL.md')));
      let incompleteDiscovery = false;
      for await (const path of skillFiles(root)) {
        if (!paths.has(path)) {
          incompleteDiscovery = true;
          break;
        }
      }
      if (incompleteDiscovery) {
        report(
          `Retaining skills from ${sanitizeMetadata(url)}. Some SKILL.md files could not be discovered.`
        );
        continue;
      }
      const { deletedSkills } = resolveSkillLocations(
        names,
        lock,
        discovered.map((skill) => ({
          name: skill.name,
          skillPath: join(relative(root, skill.path), 'SKILL.md').split(sep).join('/'),
        }))
      );
      for (const name of deletedSkills) {
        if (!(await upstreamPathIsMissing(root, lock[name]!.skillPath!))) continue;
        const safeName = sanitizeMetadata(name);
        candidates++;
        const globalEntry = globalLock?.[name];
        const state = globalEntry ? await globalCopyState(name, globalEntry) : undefined;
        const reason = globalEntry ? null : await pruneSkipReason(name, false, lock, root);
        const retainReason =
          reason ??
          (state === 'edited' ? 'local edits detected' : undefined) ??
          (state === 'unsafe' ? 'its install paths cannot be verified' : undefined);
        if (dryRun) {
          if (retainReason) {
            console.log(`Would retain ${safeName}: ${retainReason}.`);
          } else if (state === 'unknown') {
            console.log(
              `Would retain ${safeName}: local changes cannot be verified without review.`
            );
          } else {
            console.log(`Would prune ${safeName} (verified).`);
          }
          continue;
        }
        if (retainReason) {
          report(`Retaining ${safeName}: ${retainReason}.`);
          continue;
        }
        if (state === 'unknown' && !canPrompt) {
          report(
            `Retaining ${safeName}: local changes cannot be verified. Rerun interactively to review removal.`
          );
          continue;
        }
        if (!values.yes) {
          if (!canPrompt) continue;
          const confirmed = await p.confirm({
            message: `Remove ${safeName}${state === 'unknown' ? ' (local changes cannot be verified)' : ''}?`,
            initialValue: false,
          });
          if (p.isCancel(confirmed)) return;
          if (!confirmed) continue;
          if (globalEntry) {
            const latest = await globalCopyState(name, globalEntry);
            if (latest !== 'clean' && !(state === 'unknown' && latest === 'unknown')) continue;
          } else if (await pruneSkipReason(name, false, lock, root)) {
            continue;
          }
        }
        await removeCommand([name], { global, yes: true, config, failOnAgentError: true });
      }
    } catch (error) {
      report(`Retaining skills from ${sanitizeMetadata(url)}: ${formatError(error)}`);
      process.exitCode = 1;
    } finally {
      if (checkout) await cleanupTempDir(checkout);
    }
  }
  if (candidates === 0) console.log('No confirmed upstream deletions.');
}
