import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listInstalledSkills } from '../../agents/installer.ts';
import { readLocalLock, type LocalSkillLockEntry } from '../../lock/local.ts';
import { readSkillLock, type SkillLockEntry } from '../../lock/global.ts';
import { getSkillListState } from '../../skills/list-state.ts';
import { readSkillProvenance, describeSkillProvenance } from './provenance.ts';
import { diagnostics } from '../../diagnostics.ts';
import { isSkillGlob } from '../../skills/discovery.ts';
import { sanitizeMetadata, stripTerminalEscapes } from '../../skills/sanitize.ts';
import { GITHUB_FULL_NAME } from '../../sources/parser.ts';
import { fetchSearchMatches, searchRankedSkills } from '../../sources/search.ts';
import {
  isManagerAuditRequest,
  managerAuditEnv,
  managerAuditResponse,
  type ManagerAuditApproval,
} from './audit.ts';
import type { AgentType } from '../../types.ts';

export type ManagerAction = 'check' | 'update' | 'remove' | 'install';
export interface ManagerItem {
  id: string;
  name: string;
  source: string;
  status: string;
  /** Short, user-facing overview. Full metadata stays in details. */
  summary?: string[];
  details: string[];
  names: string[];
  trackedNames: string[];
  path?: string;
  /** Present only for a result returned by skills.sh discovery. */
  install?: { source: string; name: string };
}
export interface ManagerInventory {
  skills: ManagerItem[];
  sources: ManagerItem[];
}
export interface ManagerServices {
  load(global: boolean, agentFilter?: AgentType[]): Promise<ManagerInventory>;
  discover(query: string, signal: AbortSignal): Promise<ManagerItem[]>;
  inspect(item: ManagerItem): Promise<string>;
  run(
    action: ManagerAction,
    items: ManagerItem[],
    global: boolean,
    onOutput: (text: string) => void,
    signal: AbortSignal,
    approveAudit: ManagerAuditApproval
  ): Promise<number>;
}

export async function loadManagerInventory(
  global: boolean,
  agentFilter?: AgentType[]
): Promise<ManagerInventory> {
  const cwd = process.cwd();
  const [installed, lock] = await Promise.all([
    listInstalledSkills({ global, agentFilter, cwd }),
    global ? readSkillLock() : readLocalLock(cwd),
  ]);
  const locked: Record<string, SkillLockEntry | LocalSkillLockEntry> = lock.skills;
  const { getLockEntry, missing, statusOf } = await getSkillListState(
    installed,
    locked,
    cwd,
    agentFilter !== undefined
  );
  const lockNames = new Map(Object.entries(locked).map(([name, entry]) => [entry, name]));
  const rows = [
    ...installed.map((skill) => {
      const entry = getLockEntry(skill.name);
      return {
        name: (entry && lockNames.get(entry)) ?? skill.name,
        skill,
        entry,
        status: statusOf(skill),
      };
    }),
    ...missing.map(([name, entry]) => ({ name, skill: undefined, entry, status: 'missing' })),
  ];
  const skills = await Promise.all(
    rows.map(async ({ name, skill, entry, status }): Promise<ManagerItem> => {
      const provenance = await readSkillProvenance(skill?.canonicalPath, entry);
      const description = skill?.description ?? 'Not installed.';
      const briefDescription =
        description.length > 240
          ? `${description.slice(0, 237).replace(/\s+\S*$/, '')}…`
          : description;
      return {
        id: name,
        name: sanitizeMetadata(name),
        source: sanitizeMetadata(provenance.source),
        status,
        names: [name],
        trackedNames: entry ? [name] : [],
        path: skill?.canonicalPath,
        summary: [
          briefDescription,
          ...(provenance.recordedBy !== 'No source record'
            ? ['', `Source: ${provenance.source}`]
            : []),
          ...(provenance.version
            ? [`Version: ${provenance.version}`]
            : provenance.ref || provenance.commit
              ? [`Revision: ${provenance.commit?.slice(0, 7) ?? provenance.ref}`]
              : []),
          ...(status === 'modified' ? ['', 'Local changes'] : []),
        ].map(sanitizeMetadata),
        details: [
          `Status: ${status}${!entry ? ' (no entry in this scope’s skills lockfile)' : ''}`,
          ...describeSkillProvenance(provenance),
          '',
          skill?.description ?? 'Missing from disk',
          '',
          `Agents: ${skill?.agents.join(', ') || 'none'}`,
        ].map(sanitizeMetadata),
      };
    })
  );
  skills.sort((a, b) => a.name.localeCompare(b.name));
  const groups = new Map<string, ManagerItem[]>();
  for (const skill of skills) {
    const key = skill.source.startsWith('Unknown') ? 'No recorded source' : skill.source;
    groups.set(key, [...(groups.get(key) ?? []), skill]);
  }
  const sources = [...groups]
    .map(([source, items]): ManagerItem => ({
      id: source,
      name: source,
      source,
      status: `${items.length} skills`,
      names: items.flatMap((item) => item.names),
      trackedNames: items.flatMap((item) => item.trackedNames),
      summary: [`${items.length} skills`, '', ...items.map((item) => item.name)],
      details: [
        `Source: ${source}`,
        `${items.length} skills in this scope`,
        '',
        ...items.map((item) => `${item.name} · ${item.status}`),
        '',
        'Actions apply to this source’s skills in the selected scope.',
      ],
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { skills, sources };
}

/** Use the existing search endpoint, with cancellation and a finite network timeout. */
export async function discoverManagerSkills(
  query: string,
  signal: AbortSignal
): Promise<ManagerItem[]> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const { skills } = await searchRankedSkills(query, (term) =>
    fetchSearchMatches(term, undefined, requestSignal)
  );
  requestSignal.throwIfAborted();
  const seen = new Set<string>();
  return skills
    .flatMap((skill) => {
      const [owner, repo, ...path] = skill.slug.split('/');
      const source = skill.source || (owner && repo ? `${owner}/${repo}` : '');
      const name = path.at(-1) || skill.name;
      const id = skill.slug || `${source}/${name}`;
      if (!name || isSkillGlob(name) || !GITHUB_FULL_NAME.test(source) || seen.has(id)) return [];
      seen.add(id);
      return [{ ...skill, id, source, installName: name }];
    })
    .slice(0, 50)
    .map((skill) => ({
      id: skill.id,
      name: skill.name,
      source: skill.source,
      status: 'available',
      names: [],
      trackedNames: [],
      install: { source: skill.source, name: skill.installName },
      summary: [
        `Source: ${skill.source}`,
        ...(typeof skill.installs === 'number'
          ? [`${skill.installs.toLocaleString('en-US')} installs`]
          : []),
      ],
      details: [
        `Source: ${skill.source}`,
        `Installs: ${skill.installs ?? 'Unknown'}`,
        ...(skill.slug ? [`Directory: https://skills.sh/${skill.slug}`] : []),
        '',
        'Enter to install. The recorded source and version will appear after installation.',
      ],
    }));
}

/** Build argument arrays, keeping skill names literal even when they start with a dash. */
export function managerCommand(
  action: ManagerAction,
  items: ManagerItem[],
  global: boolean,
  noConfig?: boolean
): string[] {
  const options = [global ? '-g' : '-p', '-y', ...(noConfig ? ['--no-config'] : [])];
  if (action === 'install') {
    const install = items[0]?.install;
    if (items.length !== 1 || !install)
      throw diagnostics.SKILLS_MANAGEMENT_FAILED({
        reason: 'Select one search result to install.',
      });
    return [
      'add',
      ...options,
      `--skill=${install.name}`,
      '--',
      `https://github.com/${install.source}`,
    ];
  }
  const names = [
    ...new Set(items.flatMap((item) => (action === 'remove' ? item.names : item.trackedNames))),
  ];
  if (!names.length)
    throw diagnostics.SKILLS_MANAGEMENT_FAILED({
      reason:
        'No selected skills have entries in this scope’s skills lockfile. Add the skill with this CLI to enable updates.',
    });
  return [action, ...options, '--', ...names];
}

/** Isolate CLI output from Ink's terminal renderer; invoke the same source or built CLI. */
export function runManagerCommand(
  cliPath: string,
  args: string[],
  onOutput: (text: string) => void,
  signal: AbortSignal,
  approveAudit?: ManagerAuditApproval
): Promise<number> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NO_COLOR: '1',
        [managerAuditEnv]: approveAudit ? '1' : undefined,
      },
      stdio: ['ignore', 'pipe', 'pipe', ...(approveAudit ? ['ipc' as const] : [])],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream
        ?.setEncoding('utf8')
        .on('data', (chunk: string) => onOutput(stripTerminalEscapes(chunk)));
    }
    if (approveAudit) {
      child.on('message', (request) => {
        if (!isManagerAuditRequest(request) || signal.aborted) return;
        void approveAudit(request)
          .catch(() => false)
          .then((approved) => {
            if (child.connected && !signal.aborted) {
              child.send(managerAuditResponse(request.id, approved), (error) => {
                if (error && child.connected) child.disconnect();
              });
            }
          });
      });
    }
    const cancel = () => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        const kill = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        kill.on('error', () => child.kill());
      } else {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          child.kill();
        }
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    child.once('error', reject);
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) reject(signal.reason);
      else resolve(code ?? 1);
    });
  });
}

export function createManagerServices(cliPath: string, noConfig?: boolean): ManagerServices {
  return {
    load: loadManagerInventory,
    discover: discoverManagerSkills,
    inspect: async (item) => {
      if (!item.path)
        throw diagnostics.SKILLS_MANAGEMENT_FAILED({ reason: 'This skill is missing from disk.' });
      return stripTerminalEscapes(await readFile(join(item.path, 'SKILL.md'), 'utf8'));
    },
    run: (action, items, global, onOutput, signal, approveAudit) =>
      runManagerCommand(
        cliPath,
        managerCommand(action, items, global, noConfig),
        onOutput,
        signal,
        action === 'install' || action === 'update' ? approveAudit : undefined
      ),
  };
}
