import { existsSync } from 'fs';
import { join, posix } from 'path';
import { agents } from '../agents/definitions.ts';
import { getCanonicalPath, listInstalledSkills } from '../agents/installer.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { addSkillToLock, readSkillLock, type SkillLockEntry } from '../lock/global.ts';
import { confirmFlaggedSkill, findFlaggedAudits } from '../security/audit.ts';
import { filterSkills } from '../skills/discovery.ts';
import { sanitizeMetadata, sanitizeName } from '../skills/sanitize.ts';
import { parseSource } from '../sources/parser.ts';
import type { AgentType, ParsedSource, Skill } from '../types.ts';
import {
  downloadLockFields,
  fetchSources,
  getSkillRepoPaths,
  globalWellKnownLockEntry,
  installFetched,
  isWellKnownSourceSkill,
  renameSkill,
  releaseSource,
  type ResolvedSkills,
} from './add/pipeline.ts';
import { buildInstallTargets, defaultInstallMode } from './add/targets.ts';
import {
  buildLocalCloneSource,
  buildUpdateInstallSource,
  formatSourceInput,
  lockedSubpathForUpdate,
  shouldUseFullDepthForUpdate,
} from './update/source.ts';

function reportFailure(reason: string): void {
  console.error(formatError(diagnostics.SKILLS_MANAGEMENT_FAILED({ reason })));
  process.exitCode = 1;
}

function restoreSource(entry: SkillLockEntry): { url: string; parsed: ParsedSource } | null {
  if (entry.sourceType === 'download') {
    return entry.sourceUrl
      ? { url: entry.sourceUrl, parsed: { type: 'download', url: entry.sourceUrl } }
      : null;
  }
  if (entry.sourceType === 'well-known') {
    const url = entry.sourceBaseUrl ?? entry.sourceUrl?.split('/.well-known/')[0];
    return url ? { url, parsed: { type: 'well-known', url } } : null;
  }
  const ref = entry.commit ?? entry.ref;
  if (entry.sourceType === 'git') {
    const url = buildLocalCloneSource(entry);
    if (!url) return null;
    const folder = entry.skillPath ? posix.dirname(entry.skillPath.replaceAll('\\', '/')) : '.';
    return {
      url: formatSourceInput(url, ref),
      parsed: { type: 'git', url, ref, ...(folder !== '.' && { subpath: folder }) },
    };
  }
  const url = buildUpdateInstallSource({ ...entry, ref });
  if (!url) return null;
  const parsed = parseSource(
    url,
    entry.sourceType === 'github' ? { githubHost: 'github.com' } : {}
  );
  const subpath = lockedSubpathForUpdate(entry);
  return { url, parsed: subpath ? { ...parsed, subpath } : parsed };
}

function findLockedSkill(
  resolved: ResolvedSkills | null,
  entry: SkillLockEntry,
  name: string
): Skill | undefined {
  if (!resolved) return;
  if (entry.commit && resolved.commit?.toLowerCase() !== entry.commit.toLowerCase()) return;
  const matching = filterSkills(resolved.skills, [entry.skillName ?? name]);
  const downloaded = resolved.downloads && downloadLockFields(resolved.downloads, matching);
  const lockedPath = entry.skillPath?.replaceAll('\\', '/');
  const located = lockedPath
    ? matching.filter(
        (skill) =>
          (downloaded?.get(skill)?.skillPath ??
            getSkillRepoPaths(resolved, [skill])[skill.name]) === lockedPath
      )
    : matching;
  if (located.length === 1) return entry.skillName ? renameSkill(located[0]!, name) : located[0];
}

/** Restore missing global skills, or reinstall all tracked skills with --force. */
export async function runGlobalRestore(
  options: { dryRun?: boolean; force?: boolean; frozenLockfile?: boolean; yes?: boolean },
  getAgents: () => Promise<AgentType[]>
): Promise<void> {
  if (options.frozenLockfile === true) {
    reportFailure('Global restore does not support --frozen-lockfile.');
    return;
  }
  const lock = await readSkillLock();
  const installed = new Set(
    (await listInstalledSkills({ global: true })).map((skill) => sanitizeName(skill.name))
  );
  const pending = Object.entries(lock.skills).filter(
    ([name]) =>
      options.force ||
      (!installed.has(sanitizeName(name)) &&
        !existsSync(join(getCanonicalPath(name, { global: true }), 'SKILL.md')))
  );
  if (pending.length === 0) {
    console.log('No global skills to restore.');
    return;
  }

  const requests = pending.flatMap(([name, entry]) => {
    const source = restoreSource(entry);
    if (!source) {
      console.error(
        formatError(diagnostics.SKILLS_LOCK_MISSING_SOURCE_URL({ skill: sanitizeMetadata(name) }))
      );
      process.exitCode = 1;
      return [];
    }
    console.log(
      `${options.dryRun ? 'Would restore' : 'Restoring'} ${sanitizeMetadata(name)} from ${sanitizeMetadata(source.url)}`
    );
    return [
      {
        name,
        entry,
        parsed: source.parsed,
        skills: [entry.skillName ?? name],
        fullDepth: entry.sourceType === 'download' || shouldUseFullDepthForUpdate(entry),
        includeDuplicateNames: true,
      },
    ];
  });
  if (requests.length === 0) return;

  const targetAgents = (await getAgents()).filter((agent) => agents[agent].globalSkillsDir);
  if (targetAgents.length === 0) throw diagnostics.SKILLS_NO_TARGET_AGENTS();
  if (options.dryRun) return;
  const targets = buildInstallTargets(targetAgents, [undefined]);
  const fetched = await fetchSources(requests);
  try {
    const selected = requests.map(({ entry, name }, index) =>
      findLockedSkill(fetched[index]!.resolved, entry, name)
    );
    const flagged = await findFlaggedAudits(
      fetched.map(({ parsed }, index) => ({
        parsed,
        skills: selected[index] ? [selected[index]!] : [],
      }))
    );
    for (const [index, { name, entry, skills }] of requests.entries()) {
      const source = fetched[index]!;
      const skill = selected[index];
      const safeName = sanitizeMetadata(name);
      if (!skill) {
        reportFailure(`${safeName}: ${source.error ?? 'No unique match for the locked skill'}`);
        continue;
      }
      const allowed = await confirmFlaggedSkill(flagged.get(skill), {
        prompt: !options.yes && Boolean(process.stdin.isTTY),
        message: (name) => `Restore ${name} anyway?`,
        onDecline: () => console.log(`Skipped ${safeName}`),
      });
      if (!allowed) continue;
      const outcome = await installFetched(source, {
        skills,
        select: async () => [skill],
        placement: {
          global: true,
          targets,
          mode: entry.installMode ?? defaultInstallMode(targets, true),
        },
      });
      const restored = outcome.installed[0];
      if (outcome.error || outcome.failed.length > 0 || !restored) {
        reportFailure(
          `${safeName}: ${outcome.error ?? (outcome.failed.join(', ') || 'No skill installed')}`
        );
      }
      if (!restored) continue;
      try {
        await addSkillToLock(name, {
          ...entry,
          ...(source.resolved?.commit && { commit: source.resolved.commit }),
          skillFolderHash: restored.hash,
          ...(isWellKnownSourceSkill(restored.skill) &&
            globalWellKnownLockEntry(source.parsed.url, restored.skill.wellKnown)),
        });
      } catch (error) {
        reportFailure(`${safeName}: ${formatError(error)}`);
      }
    }
  } finally {
    await Promise.all(fetched.map(releaseSource));
  }
}
