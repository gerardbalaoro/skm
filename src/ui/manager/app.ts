import {
  Input,
  Listbox,
  align,
  drawBox,
  inset,
  matchesShortcut,
  scrollByKey,
  scrollIntoView,
  split,
  text,
  truncate,
  widthOf,
  wrap,
  type AppOptions,
  type Frame,
  type Key,
  type Rect,
  type StyleInput,
} from 'tui';
import { formatError } from '../../diagnostics.ts';
import { sanitizeMetadata, stripTerminalEscapes } from '../../skills/sanitize.ts';
import type { AgentType } from '../../types.ts';
import type { ManagerAuditRequest } from './audit.ts';
import type { ManagerAction, ManagerInventory, ManagerItem, ManagerServices } from './services.ts';

const tabs = ['Installed', 'Discover', 'Sources'] as const;
type Tab = (typeof tabs)[number];
type Mode = 'browse' | 'search' | 'actions' | 'confirm' | 'output' | 'help';

interface TabState {
  query: string;
  highlight: string;
  selected: Set<string>;
  notice: string;
  scroll: number;
}

interface ManagerAppProps {
  services: ManagerServices;
  global: boolean;
  agentFilter?: AgentType[];
  onExit?: () => void;
}

const minimum = { columns: 52, rows: 16 };
const emptyInventory = (): ManagerInventory => ({ skills: [], sources: [] });
const newTabState = (): TabState => ({
  query: '',
  highlight: '',
  selected: new Set(),
  notice: '',
  scroll: 0,
});

function line(frame: Frame, rect: Rect, row: number, value: string, style?: StyleInput): void {
  if (row < rect.rows) text(frame, rect.x, rect.y + row, value, style, rect);
}

function lines(frame: Frame, rect: Rect, values: string[], offset = 0): void {
  for (const [row, value] of values.slice(offset, offset + rect.rows).entries()) {
    line(frame, rect, row, value);
  }
}

function panel(frame: Frame, rect: Rect, style: StyleInput): Rect {
  return inset(
    drawBox(frame.cells, rect, { border: 'rounded', style: frame.styles.style(style) }),
    [0, 1]
  );
}

function paragraphs(value: string, rect: Rect): string[] {
  return wrap(stripTerminalEscapes(value).replace(/\r\n?/g, '\n'), Math.max(1, rect.columns));
}

function limitOffset(offset: number, total: number, rows: number): number {
  return Math.min(offset, Math.max(0, total - rows));
}

function fits(rect: Rect): boolean {
  return rect.columns >= minimum.columns && rect.rows >= minimum.rows;
}

export function createManagerApp({
  services,
  global: initialGlobal,
  agentFilter,
  onExit,
}: ManagerAppProps): AppOptions & { dispose(): void } {
  const views: Record<Tab, TabState> = {
    Installed: newTabState(),
    Discover: newTabState(),
    Sources: newTabState(),
  };
  let tab: Tab = 'Installed';
  let global = initialGlobal;
  let mode: Mode = 'browse';
  let inventory = emptyInventory();
  let discoveries: ManagerItem[] = [];
  let loading = true;
  let loadError = '';
  let searching = false;
  let busy = false;
  let pending: { action: ManagerAction; items: ManagerItem[] } | undefined;
  let audit: ManagerAuditRequest | undefined;
  let auditReply: ((approved: boolean) => void) | undefined;
  let approve = false;
  let output = '';
  let outputStatus = '';
  let offset = 0;
  let scrollTotal = 0;
  let scrollRows = 1;
  let search: AbortController | undefined;
  let operation: AbortController | undefined;
  let loadGeneration = 0;
  let inspection = 0;
  let active = true;
  let redraw: (() => void) | undefined;

  const scope = () => (global ? 'Global' : 'Project');
  const tabItems = () =>
    tab === 'Installed' ? inventory.skills : tab === 'Sources' ? inventory.sources : discoveries;
  const visibleItems = () => {
    const items = tabItems();
    const query = views[tab].query.toLowerCase();
    return tab === 'Discover' || !query
      ? items
      : items.filter((item) =>
          `${item.name} ${item.source} ${item.status}`.toLowerCase().includes(query)
        );
  };
  const currentItem = (items: ManagerItem[]) =>
    items.find((item) => item.id === views[tab].highlight) ?? items[0];
  const targets = () => {
    const { selected } = views[tab];
    if (selected.size) return tabItems().filter((item) => selected.has(item.id));
    const current = currentItem(visibleItems());
    return current ? [current] : [];
  };

  async function reload(): Promise<void> {
    const generation = ++loadGeneration;
    loading = true;
    loadError = '';
    redraw?.();
    try {
      const result = await services.load(global, agentFilter);
      if (!active || generation !== loadGeneration) return;
      inventory = result;
      views.Installed.selected = new Set(
        result.skills.filter(({ id }) => views.Installed.selected.has(id)).map(({ id }) => id)
      );
      views.Sources.selected = new Set(
        result.sources.filter(({ id }) => views.Sources.selected.has(id)).map(({ id }) => id)
      );
    } catch (error) {
      if (active && generation === loadGeneration) loadError = formatError(error);
    } finally {
      if (active && generation === loadGeneration) {
        loading = false;
        redraw?.();
      }
    }
  }

  function dispose(): void {
    if (!active) return;
    active = false;
    search?.abort();
    operation?.abort();
    auditReply?.(false);
  }

  function append(chunk: string): void {
    if (!active) return;
    output = (output + stripTerminalEscapes(chunk)).slice(-100_000);
    redraw?.();
  }

  async function execute(action: ManagerAction, items: ManagerItem[]): Promise<void> {
    const controller = new AbortController();
    const currentView = views[tab];
    const scopeName = scope().toLowerCase();
    operation = controller;
    pending = undefined;
    mode = 'output';
    offset = 0;
    output = '';
    busy = true;
    outputStatus = `${action} · ${scopeName} · ${items.length} selection(s)`;
    try {
      const code = await services.run(
        action,
        items,
        global,
        append,
        controller.signal,
        (request) => {
          if (!active || controller.signal.aborted || auditReply) return Promise.resolve(false);
          return new Promise((resolve) => {
            const abort = () => reply(false);
            const reply = (approved: boolean) => {
              controller.signal.removeEventListener('abort', abort);
              auditReply = undefined;
              audit = undefined;
              offset = 0;
              if (active) redraw?.();
              resolve(approved);
            };
            auditReply = reply;
            controller.signal.addEventListener('abort', abort, { once: true });
            audit = request;
            approve = false;
            offset = 0;
            redraw?.();
          });
        }
      );
      if (!active) return;
      await reload();
      outputStatus = `${action}: ${code === 0 ? 'completed' : `exited ${code}`} · ${scopeName}`;
    } catch (error) {
      if (active) {
        append(`\n${controller.signal.aborted ? 'Operation cancelled.' : formatError(error)}\n`);
        outputStatus = controller.signal.aborted ? 'Cancelled' : 'Operation failed';
      }
    } finally {
      auditReply?.(false);
      busy = false;
      currentView.selected.clear();
      operation = undefined;
      if (active) redraw?.();
    }
  }

  function requestAction(action: string): void {
    if (loading || busy) return;
    const inspectionId = ++inspection;
    if (action === 'back') {
      mode = 'browse';
      return;
    }
    const items = targets();
    if (!items.length) return;
    if (action === 'inspect' || action === 'details') {
      mode = 'output';
      offset = 0;
      outputStatus = '';
      output = '';
      if (action === 'details') {
        output = items.map((item) => `${item.name}\n${item.details.join('\n')}`).join('\n\n');
      } else {
        void services.inspect(items[0]!).then(
          (value) => {
            if (active && inspectionId === inspection) {
              output = value;
              redraw?.();
            }
          },
          (error) => {
            if (inspectionId === inspection) append(formatError(error));
          }
        );
      }
      return;
    }
    const operationName = action as ManagerAction;
    if (
      (operationName === 'check' || operationName === 'update') &&
      !items.some((item) => item.trackedNames.length)
    ) {
      views[tab].notice =
        'No skills lock entries in this selection. Add the skill with this CLI to enable updates.';
      mode = 'browse';
      return;
    }
    if (operationName === 'check') {
      void execute(operationName, items);
    } else {
      pending = { action: operationName, items };
      approve = false;
      mode = 'confirm';
    }
  }

  async function submitSearch(value: string): Promise<void> {
    const view = views[tab];
    view.query = value;
    view.notice = '';
    view.scroll = 0;
    mode = 'browse';
    offset = 0;
    if (tab !== 'Discover') return;

    search?.abort();
    discoveries = [];
    view.highlight = '';
    if (!value.trim()) {
      search = undefined;
      searching = false;
      return;
    }
    const controller = new AbortController();
    search = controller;
    searching = true;
    try {
      const results = await services.discover(value.trim(), controller.signal);
      if (active && search === controller) discoveries = results;
    } catch (error) {
      if (active && search === controller) view.notice = formatError(error);
    } finally {
      if (active && search === controller) {
        searching = false;
        redraw?.();
      }
    }
  }

  function browseKey(key: Key): boolean {
    const view = views[tab];
    const input = key.name === 'char' && key.alone && !key.ctrl && !key.alt ? key.text : '';
    if (key.name === 'tab' || key.name === 'left' || key.name === 'right') {
      const step = key.name === 'left' || key.shift ? -1 : 1;
      tab = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length]!;
      offset = 0;
      return true;
    }
    if (input === '?') {
      mode = 'help';
      return true;
    }
    if (input === '/') {
      mode = 'search';
      return true;
    }
    if (input === 'g') {
      global = !global;
      inventory = emptyInventory();
      for (const state of Object.values(views)) {
        Object.assign(state, { highlight: '', notice: '', scroll: 0 });
        state.selected.clear();
      }
      offset = 0;
      void reload();
      return true;
    }
    if (input === 'r') {
      void reload();
      return true;
    }
    if (loading) return false;

    const items = visibleItems();
    const current = currentItem(items);
    const direction =
      key.name === 'down' || input === 'j' ? 1 : key.name === 'up' || input === 'k' ? -1 : 0;
    if (direction && current) {
      const next = (items.indexOf(current) + direction + items.length) % items.length;
      view.highlight = items[next]!.id;
      offset = 0;
      return true;
    }
    if (key.name === 'enter' && key.alone && current) {
      mode = 'actions';
      return true;
    }
    if (tab !== 'Discover') {
      if (input === 'a') {
        const deselect = items.every(({ id }) => view.selected.has(id));
        for (const { id } of items) {
          if (deselect) view.selected.delete(id);
          else view.selected.add(id);
        }
        return true;
      }
      if (input === 'x') {
        view.selected.clear();
        return true;
      }
      if (input === ' ' && current) {
        if (view.selected.has(current.id)) view.selected.delete(current.id);
        else view.selected.add(current.id);
        return true;
      }
      const action = { c: 'check', u: 'update', d: 'remove' }[input as 'c' | 'u' | 'd'];
      if (action) {
        requestAction(action);
        return true;
      }
    }
    if (input === 'i') {
      requestAction(tab === 'Discover' ? 'install' : tab === 'Sources' ? 'details' : 'inspect');
      return true;
    }
    if (key.name !== 'pageup' && key.name !== 'pagedown') return false;
    offset = scrollByKey(offset, key, scrollRows, scrollTotal) ?? offset;
    return true;
  }

  function keys(key: Key, frame: Frame): boolean {
    if (
      matchesShortcut(key, 'ctrl+c') ||
      (matchesShortcut(key, 'q') &&
        key.alone &&
        ((!audit && (mode === 'browse' || mode === 'help' || mode === 'output')) ||
          !fits(frame.rect)))
    ) {
      dispose();
      onExit?.();
      return true;
    }
    if (key.name === 'escape') {
      if (busy) {
        operation?.abort();
        return true;
      }
      if (searching && tab === 'Discover') {
        search?.abort();
        search = undefined;
        searching = false;
        views.Discover.notice = 'Search cancelled';
      } else {
        views[tab].notice = '';
      }
      inspection++;
      mode = 'browse';
      pending = undefined;
      offset = 0;
      return true;
    }
    if (!active || !fits(frame.rect)) return false;
    if (audit || mode === 'confirm') {
      if (key.name === 'up' || key.name === 'down') {
        approve = key.name === 'up';
        return true;
      }
      if (key.name === 'enter' && key.alone) {
        if (audit) auditReply?.(approve);
        else if (pending && approve) void execute(pending.action, pending.items);
        else {
          pending = undefined;
          mode = 'browse';
        }
        return true;
      }
      if (audit && (key.name === 'pageup' || key.name === 'pagedown')) {
        offset = scrollByKey(offset, key, scrollRows, scrollTotal) ?? offset;
        return true;
      }
      return false;
    }
    if (mode === 'help' && key.alone && key.text === '?') {
      mode = 'browse';
      return true;
    }
    if (mode === 'output') {
      const next = scrollByKey(offset, key, scrollRows, scrollTotal);
      if (next === null) return false;
      offset = next;
      return true;
    }
    return mode === 'browse' && !busy && browseKey(key);
  }

  function drawScrollable(frame: Frame, rect: Rect, value: string): void {
    const wrapped = paragraphs(value, rect);
    scrollRows = rect.rows;
    scrollTotal = wrapped.length;
    offset = limitOffset(offset, wrapped.length, rect.rows);
    lines(frame, rect, wrapped, offset);
  }

  function drawApproval(frame: Frame, rect: Rect): void {
    line(
      frame,
      rect,
      0,
      approve ? '› Continue' : '  Continue',
      approve ? frame.theme.highlight : frame.theme.muted
    );
    line(
      frame,
      rect,
      1,
      approve ? '  Cancel' : '› Cancel',
      approve ? frame.theme.muted : frame.theme.highlight
    );
  }

  function drawBrowsing(frame: Frame, rect: Rect, items: ManagerItem[]): void {
    const wide = frame.rect.columns >= 95;
    const [list, rule, details] = split(rect, wide ? 'columns' : 'rows', [
      { percent: wide ? 37 : 43 },
      1,
      -1,
    ]);
    const listPane = inset(list!, [0, 1]);
    const detailsPane = inset(details!, [0, 1]);
    const view = views[tab];
    const current = currentItem(items);
    if (wide) {
      for (let row = 0; row < rule!.rows; row++) line(frame, rule!, row, '│', frame.theme.border);
    } else {
      line(frame, rule!, 0, '─'.repeat(rule!.columns), frame.theme.border);
    }

    if (!current) {
      const empty = loading
        ? 'Loading…'
        : tab === 'Discover'
          ? 'Press / to search skills.sh.'
          : 'No skills match. Press / to filter or g to change scope.';
      lines(frame, listPane, paragraphs(empty, listPane));
    } else {
      view.scroll = scrollIntoView(
        view.scroll,
        items.indexOf(current),
        listPane.rows,
        items.length
      );
      for (const [row, item] of items.slice(view.scroll, view.scroll + listPane.rows).entries()) {
        const mark = tab === 'Discover' ? '' : view.selected.has(item.id) ? '[x] ' : '[ ] ';
        const status =
          item.status === 'modified'
            ? ' · local changes'
            : item.status === 'missing'
              ? ' · missing'
              : tab === 'Sources'
                ? ` · ${item.status}`
                : '';
        const label = truncate(`${mark}${sanitizeMetadata(item.name)}${status}`, listPane.columns);
        const style = item === current ? frame.theme.highlight : undefined;
        line(frame, listPane, row, label, style);
      }
    }
    const [heading, summary] = split(detailsPane, 'rows', [2, -1]);
    line(frame, heading!, 0, current?.name ?? '', frame.theme.heading);
    drawScrollable(
      frame,
      summary!,
      (current?.summary ?? current?.details ?? ['No selection.']).join('\n')
    );
  }

  function drawBody(frame: Frame, rect: Rect, items: ManagerItem[]): void {
    if (audit) {
      const [heading, findings, choices] = split(
        panel(frame, rect, frame.theme.warning),
        'rows',
        [2, -1, 2]
      );
      line(frame, heading!, 0, 'Security audit flagged this skill', frame.theme.warning);
      line(frame, heading!, 1, audit.message);
      drawScrollable(frame, findings!, audit.details);
      drawApproval(frame, choices!);
      return;
    }
    if (mode === 'browse') {
      drawBrowsing(frame, rect, items);
      return;
    }
    if (mode === 'output') {
      const [heading, outputPane] = split(panel(frame, rect, frame.theme.border), 'rows', [2, -1]);
      line(
        frame,
        heading!,
        0,
        busy ? 'Operation running…' : 'Result · Esc returns to browsing',
        frame.theme.heading
      );
      drawScrollable(frame, outputPane!, output || 'Waiting for output…');
      return;
    }
    if (mode === 'help') {
      const [heading, shortcuts] = split(inset(rect, [0, 2]), 'rows', [2, -1]);
      line(frame, heading!, 0, 'Keyboard shortcuts', frame.theme.heading);
      lines(frame, shortcuts!, [
        '↑↓ or j/k    Move through skills',
        'Enter        Actions for the selection',
        '/            Filter or search',
        'Tab / ⇧Tab   Switch tabs',
        'g            Switch project/global',
        'Space        Toggle selection',
        'a / x        Toggle filtered rows / Clear selection',
        'PgUp/PgDn    Scroll details or output',
        'c / u / d    Check / update / remove',
        'i / r        Inspect or install / Refresh',
        'Esc back     q quit',
      ]);
      return;
    }

    const box = align(rect, {
      width: Math.min(rect.columns, 68),
      height: mode === 'search' ? 5 : 9,
      horizontal: 'center',
    });
    const content = panel(
      frame,
      box,
      mode === 'confirm' ? frame.theme.warning : frame.theme.border
    );
    if (mode === 'search') {
      const [heading, field, hint] = split(content, 'rows', [1, 1, 1]);
      line(
        frame,
        heading!,
        0,
        tab === 'Discover' ? 'Search skills.sh' : `Filter ${tab.toLowerCase()}`,
        frame.theme.heading
      );
      Input.Root(
        frame,
        {
          id: 'manager-query',
          defaultValue: views[tab].query,
          placeholder: 'Type a name or source…',
          autoFocus: true,
          tabIndex: -1,
          onSubmit: (value) => {
            void submitSearch(value);
          },
        },
        (root) => Input.Field(root, field!)
      );
      line(frame, hint!, 0, 'Enter apply · Esc cancel', frame.theme.muted);
    } else if (mode === 'confirm' && pending) {
      const [heading, warning, choices] = split(content, 'rows', [3, -1, 2]);
      const names = [
        ...new Set(pending.items.flatMap((item) => (item.names.length ? item.names : [item.name]))),
      ];
      line(frame, heading!, 0, `Confirm ${pending.action} · ${scope()}`, frame.theme.warning);
      line(frame, heading!, 1, `${names.length} skill(s) · ${scope().toLowerCase()} scope`);
      line(frame, heading!, 2, names.map(sanitizeMetadata).join(', '));
      lines(
        frame,
        warning!,
        paragraphs(
          pending.action === 'remove'
            ? 'Removes files and links from all agents in this scope, and their lock entries.'
            : 'Upstream content can replace local edits. Uses this scope’s detected agents.',
          warning!
        )
      );
      drawApproval(frame, choices!);
    } else if (mode === 'actions') {
      const [heading, choices] = split(content, 'rows', [1, -1]);
      line(
        frame,
        heading!,
        0,
        `${targets().length} selection(s) · ${scope()}`,
        frame.theme.heading
      );
      const items =
        tab === 'Discover'
          ? [
              { label: `Install into ${scope().toLowerCase()} scope`, value: 'install' },
              { label: 'Show source', value: 'details' },
              { label: 'Back', value: 'back' },
            ]
          : [
              { label: 'Show full details', value: 'details' },
              ...(tab === 'Installed' ? [{ label: 'Read SKILL.md', value: 'inspect' }] : []),
              { label: 'Check for updates (network)', value: 'check' },
              { label: 'Update selected skills', value: 'update' },
              { label: 'Remove from all agents in this scope', value: 'remove' },
              { label: 'Back', value: 'back' },
            ];
      Listbox.Root(
        frame,
        {
          id: 'manager-actions',
          items,
          autoFocus: true,
          tabIndex: -1,
          typeahead: false,
          spaceSelects: false,
          onValueChange: requestAction,
        },
        (root) => Listbox.Content(root, choices!)
      );
    }
  }

  function view(frame: Frame): void {
    if (!redraw) {
      redraw = frame.redraw;
      void reload();
    }
    if (!fits(frame.rect)) {
      line(frame, frame.rect, 0, 'Enlarge terminal to at least 52 × 16.');
      line(frame, frame.rect, 1, 'Esc back · q quit · Ctrl+C quit');
      return;
    }
    const [title, tabBar, status, body, footer] = split(
      inset(frame.rect, [0, 2]),
      'rows',
      [2, 2, 1, -1, 1]
    );
    const items = visibleItems();
    const { query, notice, selected } = views[tab];
    const scopeLabel = `${scope()}${agentFilter?.length ? ` · ${agentFilter.join(', ')}` : ''}`;
    line(frame, title!, 0, 'Skills', frame.theme.heading);
    text(
      frame,
      title!.x + Math.max(7, title!.columns - widthOf(scopeLabel)),
      title!.y,
      scopeLabel,
      frame.theme.muted,
      title!
    );
    let x = tabBar!.x;
    for (const name of tabs) {
      const label = name === tab ? `${name} · ${items.length}` : name;
      text(
        frame,
        x,
        tabBar!.y,
        label,
        name === tab ? frame.theme.primary : frame.theme.muted,
        tabBar
      );
      x += widthOf(label) + 3;
    }
    const context =
      mode === 'output'
        ? outputStatus
        : mode !== 'browse'
          ? ''
          : tab === 'Discover'
            ? searching
              ? 'Searching…'
              : notice || (query ? `Search: ${query}` : '')
            : loading
              ? 'Loading…'
              : loadError || notice || (query ? `Filter: ${query}` : '');
    line(frame, status!, 0, context, frame.theme.muted);
    drawBody(frame, body!, items);
    const hint = audit
      ? 'PgUp/PgDn findings · ↑↓ choose · Enter confirm · Esc cancel operation'
      : mode === 'search'
        ? 'Enter apply · Esc cancel'
        : mode === 'help'
          ? 'Esc back · q quit'
          : mode === 'actions' || mode === 'confirm'
            ? '↑↓ choose · Enter confirm · Esc back'
            : mode === 'output'
              ? busy
                ? 'Esc cancel · Ctrl+C quit'
                : '↑↓ scroll · Esc back · q quit'
              : tab === 'Discover'
                ? '↑↓ move · Enter actions · / search · Tab switch · ? help · q quit'
                : 'Space select · a all · x clear · u update · d remove · Enter actions · ? help';
    line(
      frame,
      footer!,
      0,
      `${selected.size ? `${selected.size} selected · ` : ''}${hint}`,
      frame.theme.muted
    );
  }

  return { view, keys, dispose };
}
