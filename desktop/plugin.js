// Memory Manager — Hermes Desktop plugin.
// Plain disk-plugin ESM; React and the UI kit are supplied by Desktop.
// Page: /memory-manager (sidebar nav + palette command), two tabs:
//   Memory          — entry cards for MEMORY.md / USER.md (add/edit/delete/reorder)
//   Learned skills  — agent-learned skills: SKILL.md + support files, new/archive/restore/delete
// All writes go straight to the plugin's backend (ctx.rest), no chat approval.
import {
  host, useQuery, useValue, queryClient,
  ROUTES_AREA, SIDEBAR_NAV_AREA, PALETTE_AREA,
  Button, Input, Textarea, Badge, Codicon, Switch, ConfirmDialog,
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  EmptyState, ErrorState, Skeleton, SearchField, SegmentedControl, MessageTextContent,
} from '@hermes/plugin-sdk';
import { useState, useEffect, useRef, useDeferredValue } from 'react';
import { jsx, jsxs } from 'react/jsx-runtime';

const ID = 'memory-manager';
const cacheRoot = [ID, 'desktop'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function errorText(err) {
  let msg = err && err.message ? String(err.message) : String(err);
  const attempts = [msg];
  const brace = msg.indexOf('{');
  if (brace > 0) attempts.push(msg.slice(brace));
  for (const candidate of attempts) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed.detail === 'string') return parsed.detail;
      if (parsed && parsed.detail && typeof parsed.detail === 'object' && typeof parsed.detail.message === 'string') {
        return parsed.detail.message;
      }
    } catch (_) {
      /* not JSON */
    }
  }
  return msg.replace(/^Error:\s*/, '');
}

function fmtChars(n) {
  return Number(n || 0).toLocaleString('en-US');
}

// A unified package's Desktop half is app-wide, but its backend only runs in
// profiles where the plugin is enabled: the gateway answers such a request with
// 404 "plugin 'memory-manager' is not enabled in this profile".
const NOT_ENABLED_HERE_RE = /not enabled in this profile/i;

function isNotEnabledHere(err) {
  return NOT_ENABLED_HERE_RE.test(errorText(err));
}

function notEnabledHereText(profile) {
  const name = profile || 'default';
  return 'Memory Manager is not enabled in this profile. The Desktop page is app-wide, but its backend only runs in '
    + 'profiles where the plugin is enabled — turn it on for this profile in Capabilities → Plugins, or run '
    + `"hermes -p ${name} plugins enable memory-manager". Each profile edits its own memory files and learned skills.`;
}

function fmtTime(value) {
  if (value === null || value === undefined || value === '') return '—';
  const d = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtBytes(n) {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

const MONO = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' };
const MUTED = { color: 'var(--ui-text-tertiary)' };
const SECONDARY = { color: 'var(--ui-text-secondary)' };

const action = (label, onClick, opts = {}) =>
  jsx(Button, { type: 'button', variant: 'outline', onClick, ...opts, children: label }, opts.key);

function Notice({ tone = 'error', children }) {
  const style =
    tone === 'error'
      ? undefined
      : tone === 'warn'
        ? undefined
        : { borderColor: 'var(--ui-stroke-secondary)' };
  const cls =
    tone === 'error'
      ? 'rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs whitespace-pre-wrap break-words text-destructive'
      : tone === 'warn'
        ? 'rounded-md bg-amber-500/10 px-3 py-2 text-xs whitespace-pre-wrap break-words text-amber-600 dark:text-amber-300'
        : 'rounded-md border px-3 py-2 text-xs whitespace-pre-wrap break-words text-(--ui-text-secondary)';
  return jsx('div', {
    role: tone === 'ok' ? 'status' : 'alert',
    className: cls,
    style,
    children,
  });
}

function BtnRow({ children }) {
  return jsx('div', { className: 'flex flex-wrap items-center gap-2', children });
}

// ---------------------------------------------------------------------------
// Page shell
// ---------------------------------------------------------------------------
function Page({ useRead, api }) {
  const [tab, setTab] = useState('memory');
  return jsxs('main', {
    className: 'h-full overflow-auto p-5 space-y-4 text-sm text-(--ui-text-primary)',
    children: [
      jsxs('div', { className: 'space-y-1', children: [
        jsx('h1', { className: 'text-xl font-semibold', children: 'Memory Manager' }),
        jsx('p', { className: 'text-xs', style: SECONDARY, children:
          'Edit the built-in memory files and the skills Hermes learned. Saves write straight to disk with a backup — no chat approval.' }),
      ] }),
      jsx(SegmentedControl, {
        options: [{ id: 'memory', label: 'Memory' }, { id: 'skills', label: 'Learned skills' }],
        value: tab,
        onChange: (id) => setTab(id),
        sizing: 'content',
      }),
      tab === 'memory'
        ? jsx(MemoryTab, { useRead, api }, 'memory')
        : jsx(SkillsTab, { useRead, api }, 'skills'),
    ],
  });
}

// ---------------------------------------------------------------------------
// Memory tab
// ---------------------------------------------------------------------------
const MEMORY_TABS = [
  { id: 'memory', label: 'Agent memory (MEMORY.md)' },
  { id: 'user', label: 'User profile (USER.md)' },
];

function MemoryTab({ useRead, api }) {
  const overview = useRead('/memory');
  const profile = useValue(host.state.profile) || 'default';
  const [target, setTarget] = useState('memory');

  if (overview.isPending) {
    return jsx('div', { role: 'status', className: 'space-y-2', children: [
      jsx('div', { className: 'text-xs', style: SECONDARY, children: 'Loading memory…' }),
      jsx(Skeleton, { className: 'h-24 w-full' }),
    ] });
  }
  if (overview.isError) {
    const disabled = isNotEnabledHere(overview.error);
    return jsx(ErrorState, {
      title: disabled ? 'Not enabled in this profile' : 'Memory unavailable',
      description: disabled ? notEnabledHereText(profile) : errorText(overview.error),
      children: action('Retry', () => overview.refetch()),
    });
  }
  const data = overview.data && overview.data.targets ? overview.data.targets[target] : null;
  if (!data) return jsx(EmptyState, { title: 'No memory data' });

  return jsxs('div', { className: 'space-y-3', children: [
    overview.data.provider
      ? jsx(Notice, { key: 'provider', tone: 'warn', children:
          `This profile has an external memory provider configured ("${overview.data.provider}"). ` +
          'MEMORY.md / USER.md are still editable here, but that provider may not read them as the source of truth.' })
      : null,
    jsx(SegmentedControl, {
      options: MEMORY_TABS,
      value: target,
      onChange: (id) => setTarget(id),
      sizing: 'content',
    }, 'tabs'),
    jsx(MemoryEditor, { target, data, api, useRead, refetch: () => overview.refetch() }, target),
  ] });
}

function UsageBar({ count, limit, filename }) {
  const pct = limit > 0 ? Math.min(100, Math.round((count / limit) * 100)) : 0;
  const over = count > limit;
  return jsxs('div', { className: 'space-y-1', children: [
    jsxs('div', { className: 'flex items-center justify-between gap-2 text-xs', children: [
      jsx('span', { className: 'font-medium', children: filename }),
      jsx('span', {
        style: over ? { color: 'var(--dt-destructive, #c33)' } : SECONDARY,
        children: `${fmtChars(count)} / ${fmtChars(limit)} chars (${pct}%)${over ? ' — over limit' : ''}`,
      }),
    ] }),
    jsx('div', {
      className: 'w-full overflow-hidden rounded bg-(--ui-bg-tertiary)',
      style: { height: 4 },
      role: 'progressbar',
      'aria-valuemin': 0,
      'aria-valuemax': 100,
      'aria-valuenow': pct,
      children: jsx('div', {
        className: over ? 'h-full bg-destructive' : 'h-full bg-primary',
        style: { width: `${pct}%`, height: '100%' },
      }),
    }),
  ] });
}

function EntryCard({ index, total, value, disabled, onChange, onRemove, onMove }) {
  const len = String(value || '').trim().length;
  return jsxs('div', {
    className: 'rounded-md border p-2 space-y-2',
    style: { borderColor: 'var(--ui-stroke-secondary)' },
    children: [
      jsxs('div', { className: 'flex items-center justify-between gap-2', children: [
        jsx('span', { className: 'text-xs', style: MUTED, children: `Entry ${index + 1} · ${fmtChars(len)} chars` }),
        jsxs('div', { className: 'flex items-center gap-1', children: [
          jsx(Button, {
            type: 'button', variant: 'ghost', size: 'icon-xs', title: 'Move up',
            'aria-label': `Move entry ${index + 1} up`, disabled: disabled || index === 0,
            onClick: () => onMove(-1), children: jsx(Codicon, { name: 'arrow-up' }),
          }),
          jsx(Button, {
            type: 'button', variant: 'ghost', size: 'icon-xs', title: 'Move down',
            'aria-label': `Move entry ${index + 1} down`, disabled: disabled || index === total - 1,
            onClick: () => onMove(1), children: jsx(Codicon, { name: 'arrow-down' }),
          }),
          jsx(Button, {
            type: 'button', variant: 'ghost', size: 'icon-xs', title: 'Delete entry',
            'aria-label': `Delete entry ${index + 1}`, disabled,
            onClick: onRemove, children: jsx(Codicon, { name: 'trash' }),
          }),
        ] }),
      ] }),
      jsx(Textarea, {
        className: 'w-full font-mono text-xs',
        style: { ...MONO, minHeight: 76 },
        value,
        disabled,
        'aria-label': `Memory entry ${index + 1}`,
        onChange: (e) => onChange(e.target.value),
      }),
    ],
  });
}

function MemoryEditor({ target, data, api, useRead, refetch }) {
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [restoreName, setRestoreName] = useState(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const entries = draft === null ? data.entries : draft;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(data.entries);
  const draftTotal = entries
    .map((e) => String(e || '').trim())
    .filter(Boolean)
    .join('\n§\n').length;

  const setEntries = (next) => {
    setDraft(next);
    setError(null);
    setNotice(null);
  };
  const updateAt = (i, value) => setEntries(entries.map((e, idx) => (idx === i ? value : e)));
  const removeAt = (i) => setEntries(entries.filter((_, idx) => idx !== i));
  const move = (i, delta) => {
    const j = i + delta;
    if (j < 0 || j >= entries.length) return;
    const next = entries.slice();
    const moved = next.splice(i, 1)[0];
    next.splice(j, 0, moved);
    setEntries(next);
  };
  const addEntry = () => setEntries([...entries, '']);

  const doSave = async (list) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api.send(`/memory/${target}`, 'PUT', { entries: list, base_sha: data.sha256 });
      api.setData('/memory', (old) =>
        old && old.targets ? { ...old, targets: { ...old.targets, [target]: saved } } : old,
      );
      setDraft(null);
      setNotice('Saved. New sessions pick this up immediately; the current chat keeps its session-start snapshot until it compacts or restarts.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (busy) return;
    const normalized = entries.map((e) => String(e || '').trim()).filter(Boolean);
    if (normalized.length === 0) {
      if (data.entries.length > 0) {
        setConfirmClear(true);
        return;
      }
      setDraft(null);
      return;
    }
    if (normalized.length !== entries.length) {
      setError('Some entries are empty. Fill them in or remove them before saving.');
      return;
    }
    await doSave(normalized);
  };

  const restore = async () => {
    try {
      const state = await api.send(`/memory/${target}/backups/restore`, 'POST', { name: restoreName });
      api.setData('/memory', (old) =>
        old && old.targets ? { ...old, targets: { ...old.targets, [target]: state } } : old,
      );
      setDraft(null);
      setError(null);
      api.invalidate();
      host.notify({ kind: 'success', message: `Restored ${data.filename} from backup.` });
    } catch (err) {
      setError(errorText(err));
      throw err;
    }
  };

  return jsxs('div', { className: 'space-y-3', children: [
    jsx(UsageBar, { count: draftTotal, limit: data.char_limit, filename: data.filename }),

    data.error ? jsx(Notice, { children: data.error }) : null,
    !data.enabled
      ? jsx(Notice, { tone: 'warn', children:
          `${data.filename} is currently disabled in this profile's config (memory.${target === 'user' ? 'user_profile_enabled' : 'memory_enabled'} = false) — Hermes will not load these entries.` })
      : null,
    data.oversized_entry
      ? jsx(Notice, { tone: 'warn', children:
          'One entry is longer than the whole-file limit (free-form text written without § delimiters). Saving from here rewrites the file as clean §-delimited entries; the previous bytes are backed up first.' })
      : null,

    jsx('div', { className: 'text-xs', style: MUTED, children:
      data.exists
        ? `${data.filename} · modified ${fmtTime(data.mtime)} · ${fmtBytes(data.size)} · sha ${String(data.sha256 || '').slice(0, 8)}`
        : `${data.filename} does not exist yet — saving creates it.` }),

    error ? jsx(Notice, { children: error }) : null,
    notice ? jsx(Notice, { tone: 'ok', children: notice }) : null,

    entries.length === 0
      ? jsx(EmptyState, {
          title: 'No entries yet',
          description: `${data.filename} is empty. Add the first entry to get started.`,
        })
      : jsxs('div', { className: 'space-y-2', children: entries.map((entry, i) =>
          jsx(EntryCard, {
            index: i,
            total: entries.length,
            value: entry,
            disabled: busy,
            onChange: (v) => updateAt(i, v),
            onRemove: () => removeAt(i),
            onMove: (d) => move(i, d),
          }, i)) }),

    jsxs('div', { className: 'flex flex-wrap items-center gap-2', children: [
      action('Add entry', addEntry, { disabled: busy }),
      dirty ? action('Discard changes', () => { setDraft(null); setError(null); setNotice(null); }, { disabled: busy }) : null,
      dirty ? jsx(Button, { type: 'button', onClick: save, disabled: busy, children: busy ? 'Saving…' : 'Save changes' }) : null,
      action('Reload from disk', () => { setDraft(null); setError(null); setNotice(null); refetch(); }, { disabled: busy }),
      dirty ? jsx('span', { className: 'text-xs', style: SECONDARY, children: 'Unsaved changes' }) : null,
      jsx('span', { className: 'flex-1' }),
      action('History', () => setHistoryOpen(true), { disabled: busy }),
    ] }),

    jsx(MemoryHistoryDialog, {
      open: historyOpen,
      onClose: () => setHistoryOpen(false),
      target,
      filename: data.filename,
      useRead,
      onPick: (name) => setRestoreName(name),
    }),

    jsx(ConfirmDialog, {
      open: !!restoreName,
      onClose: () => setRestoreName(null),
      onConfirm: restore,
      title: `Restore backup of ${data.filename}?`,
      description: 'The current file is backed up first, then replaced with the chosen backup.',
      confirmLabel: 'Restore backup',
    }),

    jsx(ConfirmDialog, {
      open: confirmClear,
      onClose: () => setConfirmClear(false),
      onConfirm: async () => { await doSave([]); },
      title: `Clear ${data.filename}?`,
      description: 'This removes every entry from the file. A backup of the current content is kept under History.',
      confirmLabel: 'Clear all entries',
      destructive: true,
    }),
  ] });
}

function MemoryHistoryDialog({ open, onClose, target, filename, useRead, onPick }) {
  const backups = useRead(`/memory/${target}/backups`, open);
  const rows = backups.data ? backups.data.backups || [] : [];
  let body;
  if (backups.isPending) body = jsx(Skeleton, { className: 'h-24 w-full' });
  else if (backups.isError) body = jsx(Notice, { children: errorText(backups.error) });
  else if (rows.length === 0) body = jsx(EmptyState, { title: 'No backups yet', description: 'A backup is written before every save.' });
  else body = jsx('div', { className: 'space-y-1 overflow-auto', style: { maxHeight: '50vh' }, children: rows.map((row) =>
    jsxs('div', {
      className: 'flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs',
      style: { borderColor: 'var(--ui-stroke-secondary)' },
      children: [
        jsxs('div', { className: 'min-w-0 space-y-1', children: [
          jsx('div', { children: fmtTime(row.mtime) }),
          jsx('div', { style: MUTED, children: `${fmtBytes(row.size)} · ${row.name}` }),
        ] }),
        action('Restore…', () => { onPick(row.name); onClose(); }),
      ],
    }, row.name)) });

  return jsx(Dialog, { open, onOpenChange: (v) => { if (!v) onClose(); }, children:
    jsxs(DialogContent, { children: [
      jsx(DialogHeader, { children: [
        jsx(DialogTitle, { children: `Backups of ${filename}` }),
        jsx(DialogDescription, { children:
          'A copy of the raw file is saved before every write (newest first, last 20 kept). Restore replaces the current file and backs up the current bytes first.' }),
      ] }),
      backups.isPending || backups.isError || rows.length === 0 ? body : body,
      jsx(DialogFooter, { children: action('Close', onClose) }),
    ] }) });
}

// ---------------------------------------------------------------------------
// Learned skills tab
// ---------------------------------------------------------------------------
const STATE_VARIANT = { active: 'success', stale: 'warn', archived: 'outline' };

function SkillRow({ row, active, onSelect }) {
  return jsxs('button', {
    type: 'button',
    onClick: onSelect,
    'aria-pressed': active ? 'true' : 'false',
    className: 'w-full text-left rounded px-2 py-2 hover:bg-(--chrome-action-hover)',
    style: active
      ? { background: 'var(--ui-bg-tertiary)' }
      : (row.archived ? { opacity: 0.78 } : undefined),
    children: [
      jsxs('div', { className: 'flex items-center gap-2', children: [
        jsx('span', { className: 'flex-1 min-w-0 truncate text-xs font-medium', children: row.name }),
        jsx(Badge, { variant: 'outline', size: 'xs', children: row.created_by === 'agent' ? 'agent' : 'learn' }),
      ] }),
      jsxs('div', { className: 'flex flex-wrap items-center gap-2', style: { marginTop: 2 }, children: [
        jsx(Badge, { variant: STATE_VARIANT[row.state] || 'muted', size: 'xs', children: row.state }),
        jsx('span', { style: { ...MUTED, fontSize: '0.6875rem' }, children: `used ${row.use_count}` }),
        jsx('span', { style: { ...MUTED, fontSize: '0.6875rem' }, children: fmtTime(row.last_used_at || row.created_at) }),
      ] }),
    ],
  });
}

function SkillsTab({ useRead, api }) {
  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(null);
  const [creating, setCreating] = useState(false);
  const pendingSelectRef = useRef(null);

  const list = useRead(`/skills?archived=${showArchived ? 1 : 0}`);
  const profile = useValue(host.state.profile) || 'default';
  const rows = list.data ? list.data.skills || [] : [];
  const archivedCount = list.data && typeof list.data.archived_count === 'number'
    ? list.data.archived_count
    : rows.filter((r) => r.archived).length;
  const q = search.trim().toLowerCase();
  const filtered = q
    ? rows.filter((r) => `${r.name} ${r.description} ${r.category}`.toLowerCase().includes(q))
    : rows;

  useEffect(() => {
    if (!selected || !list.data) return;
    const all = list.data.skills || [];
    if (all.some((r) => r.dir === selected)) {
      if (pendingSelectRef.current === selected) pendingSelectRef.current = null;
      return;
    }
    if (pendingSelectRef.current === selected) return; // wait for the refetched list to include it
    setSelected(all.length ? all[0].dir : null);
  }, [list.data, selected]);

  const selectRow = (dir) => {
    pendingSelectRef.current = null;
    setSelected(dir);
  };

  const onCreated = (created) => {
    pendingSelectRef.current = created.dir;
    setCreating(false);
    setSelected(created.dir);
    api.invalidate();
  };

  const items = [];
  let archivedHeaderShown = false;
  if (!list.isPending && !list.isError) {
    for (const row of filtered) {
      if (row.archived && !archivedHeaderShown) {
        archivedHeaderShown = true;
        items.push(jsx('div', {
          className: 'px-2 pt-2 pb-0.5 text-[0.6875rem] uppercase tracking-wide',
          style: MUTED,
          children: `Archived (${archivedCount})`,
        }, '__archived-header'));
      }
      items.push(jsx(SkillRow, { row, active: row.dir === selected, onSelect: () => selectRow(row.dir) }, row.dir));
    }
  }

  return jsxs('div', { className: 'space-y-3', children: [
    jsxs('div', { className: 'flex flex-wrap items-center gap-2', children: [
      jsx(SearchField, {
        placeholder: 'Search learned skills',
        'aria-label': 'Search learned skills',
        value: search,
        onChange: setSearch,
        containerClassName: 'flex-1 min-w-48',
      }),
      jsxs('label', { className: 'flex items-center gap-2 text-xs', style: SECONDARY, htmlFor: 'mm-show-archived', children: [
        jsx(Switch, {
          id: 'mm-show-archived',
          checked: showArchived,
          onCheckedChange: (v) => setShowArchived(Boolean(v)),
          size: 'xs',
          'aria-label': 'Show archived skills',
        }),
        archivedCount > 0 ? `Show archived (${archivedCount})` : 'Show archived',
      ] }),
      jsx(Button, { type: 'button', onClick: () => setCreating(true), children: 'New skill' }),
    ] }),

    showArchived && !list.isPending && !list.isError
      ? jsx('div', { className: 'text-xs', style: MUTED, children:
          archivedCount > 0
            ? `Showing ${rows.length} skills, including ${archivedCount} archived from skills/.archive/ (listed at the end of the left column).`
            : 'No archived skills in skills/.archive/.' })
      : null,

    list.isError
      ? jsx(ErrorState, {
          title: isNotEnabledHere(list.error) ? 'Not enabled in this profile' : 'Skills unavailable',
          description: isNotEnabledHere(list.error) ? notEnabledHereText(profile) : errorText(list.error),
          children: action('Retry', () => list.refetch()),
        })
      : jsxs('div', { className: 'flex flex-wrap gap-3', style: { alignItems: 'flex-start' }, children: [
          jsx('div', {
            className: 'rounded-md border overflow-hidden shrink-0',
            style: { width: 264, borderColor: 'var(--ui-stroke-secondary)' },
            children: jsx('div', { className: 'overflow-auto p-1 space-y-1', style: { maxHeight: '68vh' }, children:
              list.isPending
                ? jsxs('div', { className: 'space-y-2 p-2', children: [
                    jsx(Skeleton, { className: 'h-6 w-full' }),
                    jsx(Skeleton, { className: 'h-6 w-full' }),
                    jsx(Skeleton, { className: 'h-6 w-full' }),
                  ] })
                : filtered.length === 0
                  ? jsx(EmptyState, {
                      title: rows.length === 0 ? 'No learned skills' : 'No matches',
                      description: rows.length === 0
                        ? (showArchived ? 'No agent-created skills found in skills/ or .archive/.' : 'No agent-created skills in skills/. Flip "Show archived" to look in .archive/.')
                        : 'No skill matches your search.',
                    })
                  : items,
            }),
          }),
          jsx('div', { className: 'flex-1 min-w-0', children:
            selected
              ? jsx(SkillDetail, { dir: selected, api, useRead }, selected)
              : jsx(EmptyState, {
                  title: 'Select a skill',
                  description: 'Pick a skill on the left to view and edit its SKILL.md and support files.',
                  className: 'rounded-md border',
                }),
          }),
        ] }),

    creating
      ? jsx(NewSkillDialog, { api, onClose: () => setCreating(false), onCreated })
      : null,
  ] });
}

function FileRow({ file, active, onClick }) {
  return jsxs('button', {
    type: 'button',
    onClick,
    'aria-pressed': active ? 'true' : 'false',
    className: 'w-full text-left rounded px-2 py-2 hover:bg-(--chrome-action-hover)',
    style: active ? { background: 'var(--ui-bg-tertiary)' } : undefined,
    children: [
      jsx('div', { className: 'text-xs break-all', style: MONO, children: file.path }),
      jsxs('div', { className: 'flex items-center gap-2', style: { marginTop: 2, fontSize: '0.6875rem', ...MUTED }, children: [
        jsx('span', { children: fmtBytes(file.size) }),
        file.editable ? null : jsx('span', { children: file.reason || 'read-only' }),
      ] }),
    ],
  });
}

const VIEW_MODES = [
  { id: 'edit', label: 'Edit' },
  { id: 'split', label: 'Split' },
  { id: 'preview', label: 'Preview' },
];
// Split mode: both panes get the same fixed height, and their scrolls are linked.
const PANE_HEIGHT = 460;

const fileQueryPath = (dir, path) =>
  `/skills/file?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(path)}`;

function SkillDetail({ dir, api, useRead }) {
  const detail = useRead(`/skills/detail?dir=${encodeURIComponent(dir)}`);
  const [activeFile, setActiveFile] = useState('SKILL.md');
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(null); // 'archive' | 'restore' | 'delete'
  const [pendingFile, setPendingFile] = useState(null); // { from, to } | null
  const [viewMode, setViewMode] = useState('split');
  const editorPaneRef = useRef(null);
  const previewPaneRef = useRef(null);
  // Set when one pane scrolls the other programmatically, so that pane's own
  // scroll event is consumed instead of echoing back (which would fight typing/scrolling).
  const scrollLockRef = useRef({ target: null, until: 0 });

  const fileQ = useRead(fileQueryPath(dir, activeFile), !!detail.data);

  const files = detail.data ? detail.data.files || [] : [];
  const d = detail.data;

  useEffect(() => {
    if (!d) return;
    const fs = d.files || [];
    if (!fs.some((f) => f.path === activeFile)) {
      setActiveFile(fs.length ? fs[0].path : 'SKILL.md');
      setDraft(null);
    }
  }, [d]);

  const f = fileQ.data;
  const content = draft === null ? (f && f.content != null ? f.content : '') : draft;
  const dirty = draft !== null && f && draft !== f.content;
  const isMarkdown = activeFile.toLowerCase().endsWith('.md');
  // Keep typing responsive: the preview renders the deferred copy of the draft.
  const previewText = useDeferredValue(content);

  // Split view scroll sync: proportional scrollTop mapping between the textarea
  // (bottom pane when wrapped) and the rendered preview pane.
  const handlePaneScroll = (source) => () => {
    if (!(isMarkdown && viewMode === 'split')) return;
    const editor = editorPaneRef.current ? editorPaneRef.current.querySelector('textarea') : null;
    const preview = previewPaneRef.current;
    if (!editor || !preview) return;
    const now = Date.now();
    const lock = scrollLockRef.current;
    if (lock.target === source && now < lock.until) {
      scrollLockRef.current = { target: null, until: 0 };
      return;
    }
    const from = source === 'editor' ? editor : preview;
    const to = source === 'editor' ? preview : editor;
    const toSide = source === 'editor' ? 'preview' : 'editor';
    const fromRange = from.scrollHeight - from.clientHeight;
    const toRange = to.scrollHeight - to.clientHeight;
    if (fromRange <= 0 || toRange <= 0) return;
    const ratio = Math.min(1, Math.max(0, from.scrollTop / fromRange));
    scrollLockRef.current = { target: toSide, until: now + 150 };
    to.scrollTop = Math.round(ratio * toRange);
  };

  const openFile = (p) => {
    if (p === activeFile) return;
    if (dirty) {
      setPendingFile({ from: activeFile, to: p });
      return;
    }
    setActiveFile(p);
    setDraft(null);
    setError(null);
    setNotice(null);
  };

  const saveFile = async () => {
    if (busy || !f || !f.editable) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api.send('/skills/file', 'PUT', {
        dir,
        path: activeFile,
        content,
        base_sha: f.sha256,
      });
      api.setData(fileQueryPath(dir, activeFile), saved);
      setDraft(null);
      setNotice(activeFile === 'SKILL.md'
        ? 'Saved. Changes apply the next time the skill is loaded (new sessions / /reload-skills); this chat keeps its loaded copy.'
        : 'Saved.');
      api.invalidate();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const runConfirm = async () => {
    if (!confirm || !d) return;
    setError(null);
    try {
      if (confirm === 'archive') {
        await api.send('/skills/archive', 'POST', { dir });
        host.notify({ kind: 'success', message: `Archived ${d.name}.` });
      } else if (confirm === 'restore') {
        await api.send('/skills/restore', 'POST', { dir });
        host.notify({ kind: 'success', message: `Restored ${d.name} to skills/${d.name}.` });
      } else if (confirm === 'delete') {
        await api.send('/skills/delete', 'POST', { dir });
        host.notify({ kind: 'success', message: `Deleted ${d.name} permanently.` });
      }
      api.invalidate();
    } catch (err) {
      setError(errorText(err));
      throw err;
    }
  };

  if (detail.isPending) return jsxs('div', { role: 'status', className: 'space-y-2', children: [
    jsx('div', { className: 'text-xs', style: SECONDARY, children: 'Loading skill…' }),
    jsx(Skeleton, { className: 'h-32 w-full' }),
  ] });
  if (detail.isError) return jsx(ErrorState, {
    title: 'Skill unavailable',
    description: errorText(detail.error),
    children: action('Retry', () => detail.refetch()),
  });
  if (!d) return jsx(EmptyState, { title: 'Skill not found' });

  const rec = d.record || {};
  const confirmCopy = confirm === 'archive'
    ? {
        title: `Archive ${d.name}?`,
        description: `Moves skills/${d.dir} to skills/.archive/${d.name} and marks it archived. It drops out of Hermes' skill index; restore it any time from "Show archived".`,
        confirmLabel: 'Archive skill',
        destructive: false,
      }
    : confirm === 'restore'
      ? {
          title: `Restore ${d.name}?`,
          description: `Moves the archived folder back to skills/${d.name} and marks it active.`,
          confirmLabel: 'Restore skill',
          destructive: false,
        }
      : {
          title: `Delete ${d.name} permanently?`,
          description: 'This deletes the archived folder and its usage record for good. This cannot be undone.',
          confirmLabel: 'Delete permanently',
          destructive: true,
        };

  return jsxs('div', { className: 'space-y-3 min-w-0', children: [
    jsxs('div', { className: 'space-y-2', children: [
      jsxs('div', { className: 'flex flex-wrap items-start justify-between gap-2', children: [
        jsxs('div', { className: 'min-w-0 space-y-1', children: [
          jsx('h2', { className: 'text-base font-semibold break-words', children: d.name }),
          jsx('div', { className: 'text-xs break-all', style: MUTED, children: `skills/${d.dir}` }),
          jsx('p', { className: 'text-xs whitespace-pre-wrap break-words', style: SECONDARY, children: d.description || 'No description in frontmatter.' }),
        ] }),
        jsxs('div', { className: 'flex flex-wrap items-center gap-2', children: [
          jsx(Badge, { variant: 'outline', children: rec.created_by === 'agent' ? 'self-learned' : 'learned in chat' }),
          jsx(Badge, { variant: STATE_VARIANT[d.state] || 'muted', children: d.state }),
          rec.pinned ? jsx(Badge, { variant: 'muted', children: 'pinned' }) : null,
          rec.locked ? jsx(Badge, { variant: 'muted', children: 'locked' }) : null,
        ] }),
      ] }),
      jsxs('div', { className: 'flex flex-wrap items-center gap-3 text-xs', style: MUTED, children: [
        jsx('span', { children: `used ${rec.use_count} · viewed ${rec.view_count} · patched ${rec.patch_count}` }),
        jsx('span', { children: `last used ${fmtTime(rec.last_used_at)}` }),
        jsx('span', { children: `created ${fmtTime(rec.created_at)}` }),
        rec.last_patched_at ? jsx('span', { children: `last patched ${fmtTime(rec.last_patched_at)}` }) : null,
      ] }),
      jsxs('div', { className: 'flex flex-wrap items-center gap-2', children: [
        !d.archived ? action('Archive', () => setConfirm('archive'), { disabled: busy || dirty }) : null,
        d.archived ? action('Restore', () => setConfirm('restore'), { disabled: busy || dirty }) : null,
        d.archived ? action('Delete permanently', () => setConfirm('delete'), { variant: 'destructiveOutline', disabled: busy || dirty }) : null,
        action('Reload', () => { setDraft(null); setError(null); setNotice(null); detail.refetch(); fileQ.refetch(); }, { disabled: busy }),
        dirty ? jsx('span', { className: 'text-xs', style: SECONDARY, children: 'Unsaved changes' }) : null,
      ] }),
    ] }),

    error ? jsx(Notice, { children: error }) : null,
    notice ? jsx(Notice, { tone: 'ok', children: notice }) : null,

    jsxs('div', { className: 'flex flex-wrap gap-3', style: { alignItems: 'flex-start' }, children: [
      jsx('div', {
        className: 'rounded-md border overflow-hidden shrink-0',
        style: { width: 208, borderColor: 'var(--ui-stroke-secondary)' },
        children: jsx('div', { className: 'overflow-auto p-1 space-y-1', style: { maxHeight: '60vh' }, children:
          files.length === 0
            ? jsx(EmptyState, { title: 'No files' })
            : files.map((file) => jsx(FileRow, {
                file,
                active: file.path === activeFile,
                onClick: () => openFile(file.path),
              }, file.path)),
        }),
      }),
      jsxs('div', { className: 'flex-1 min-w-0 space-y-2', style: { minWidth: 280 }, children: [
        jsxs('div', { className: 'flex flex-wrap items-center justify-between gap-2 text-xs', children: [
          jsx('span', { className: 'break-all', style: SECONDARY, children: `${activeFile}${f ? ` · ${fmtBytes(f.size)}` : ''}` }),
          busy ? jsx('span', { style: MUTED, children: 'Saving…' }) : null,
        ] }),
        fileQ.isPending
          ? jsx(Skeleton, { className: 'h-48 w-full' })
          : fileQ.isError
            ? jsx(Notice, { children: errorText(fileQ.error) })
            : !f
              ? null
              : !f.editable
                ? jsx(Notice, { tone: 'warn', children: `Not editable here: ${f.reason || 'not a UTF-8 text file'} (${fmtBytes(f.size)}).` })
                : jsxs('div', { className: 'space-y-2', children: [
                    isMarkdown
                      ? jsxs('div', { className: 'flex flex-wrap items-center justify-between gap-2', children: [
                          jsx(SegmentedControl, {
                            options: VIEW_MODES,
                            value: viewMode,
                            onChange: (id) => setViewMode(id),
                            sizing: 'content',
                          }, 'view-mode'),
                          jsx('span', { className: 'text-xs', style: MUTED, children: 'Preview follows your edits before saving.' }),
                        ] })
                      : null,
                    jsxs('div', { className: 'flex flex-wrap gap-3', style: { alignItems: 'flex-start' }, children: [
                      (!isMarkdown || viewMode !== 'preview')
                        ? jsx('div', {
                            ref: editorPaneRef,
                            className: 'flex-1 min-w-0',
                            style: isMarkdown && viewMode === 'split'
                              ? { minWidth: 260, height: PANE_HEIGHT }
                              : { minWidth: 260 },
                            children: jsx(Textarea, {
                              className: 'w-full font-mono text-xs',
                              style: isMarkdown && viewMode === 'split'
                                ? { ...MONO, height: '100%', minHeight: 0, resize: 'none' }
                                : { ...MONO, minHeight: 340 },
                              value: content,
                              disabled: busy,
                              'aria-label': `${activeFile} content`,
                              onChange: (e) => { setDraft(e.target.value); setNotice(null); },
                              onScroll: isMarkdown ? handlePaneScroll('editor') : undefined,
                            }),
                          }, 'editor')
                        : null,
                      isMarkdown && viewMode !== 'edit'
                        ? jsx('div', {
                            ref: previewPaneRef,
                            className: 'flex-1 min-w-0 rounded-md border overflow-auto p-3',
                            style: { minWidth: 260, height: PANE_HEIGHT, borderColor: 'var(--ui-stroke-secondary)' },
                            'data-md-preview': 'true',
                            'aria-label': `${activeFile} preview`,
                            onScroll: handlePaneScroll('preview'),
                            children: jsx(MessageTextContent, { text: previewText, media: false, previewOnly: true }),
                          }, 'preview')
                        : null,
                    ] }),
                    jsxs('div', { className: 'flex flex-wrap items-center gap-2', children: [
                      jsx(Button, { type: 'button', onClick: saveFile, disabled: busy || !dirty, children: busy ? 'Saving…' : 'Save file' }),
                      dirty ? action('Discard changes', () => { setDraft(null); setError(null); }, { disabled: busy }) : null,
                      activeFile === 'SKILL.md'
                        ? jsx('span', { className: 'text-xs', style: MUTED, children: 'Renaming the frontmatter name moves its usage record too.' })
                        : null,
                    ] }),
                  ] }),
      ] }),
    ] }),

    jsx(ConfirmDialog, {
      open: !!pendingFile,
      onClose: () => setPendingFile(null),
      onConfirm: () => {
        const next = pendingFile ? pendingFile.to : activeFile;
        setActiveFile(next);
        setDraft(null);
        setError(null);
        setNotice(null);
      },
      title: 'Discard unsaved changes?',
      description: pendingFile ? `Your edits to ${pendingFile.from} have not been saved. Switching to ${pendingFile.to} discards them.` : '',
      confirmLabel: 'Discard and switch',
      destructive: true,
    }),

    jsx(ConfirmDialog, {
      open: !!confirm,
      onClose: () => setConfirm(null),
      onConfirm: runConfirm,
      title: confirm ? confirmCopy.title : '',
      description: confirm ? confirmCopy.description : '',
      confirmLabel: confirm ? confirmCopy.confirmLabel : 'Confirm',
      destructive: confirm ? confirmCopy.destructive : false,
    }),
  ] });
}

function NewSkillDialog({ api, onClose, onCreated }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.send('/skills', 'POST', {
        name: name.trim(),
        description: description.trim(),
        category: category.trim() || null,
      });
      onCreated(created);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return jsx(Dialog, { open: true, onOpenChange: (v) => { if (!v && !busy) onClose(); }, children:
    jsxs(DialogContent, { children: [
      jsx(DialogHeader, { children: [
        jsx(DialogTitle, { children: 'New learned skill' }),
        jsx(DialogDescription, { children:
          'Creates skills/<category>/<name>/SKILL.md from the Hermes house template and registers it in .usage.json with created_by: learn.' }),
      ] }),
      jsxs('div', { className: 'space-y-2', children: [
        jsx('div', { className: 'text-xs', style: SECONDARY, children: 'Name (lowercase letters, digits, hyphens)' }),
        jsx(Input, {
          value: name,
          onChange: (e) => setName(e.target.value),
          placeholder: 'my-new-skill',
          'aria-label': 'Skill name',
          disabled: busy,
        }),
        jsx('div', { className: 'text-xs', style: SECONDARY, children: 'Description (shown in the skill index; keep it short)' }),
        jsx(Input, {
          value: description,
          onChange: (e) => setDescription(e.target.value),
          placeholder: 'Use when …',
          'aria-label': 'Skill description',
          disabled: busy,
        }),
        jsx('div', { className: 'text-xs', style: SECONDARY, children: 'Category folder (optional, e.g. software-development)' }),
        jsx(Input, {
          value: category,
          onChange: (e) => setCategory(e.target.value),
          placeholder: 'software-development',
          'aria-label': 'Skill category',
          disabled: busy,
        }),
      ] }),
      error ? jsx(Notice, { children: error }) : null,
      jsxs(DialogFooter, { children: [
        jsx(Button, { type: 'button', variant: 'outline', onClick: onClose, disabled: busy, children: 'Cancel' }),
        jsx(Button, { type: 'button', onClick: submit, disabled: busy || !name.trim() || !description.trim(), children: busy ? 'Creating…' : 'Create skill' }),
      ] }),
    ] }) });
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------
export default {
  id: ID,
  name: 'Memory Manager',
  register(ctx) {
    let disposed = false;
    // A registration owns its cache, so hot reload cannot reuse a pending old request.
    const cache = [...cacheRoot, ctx.source];
    const scopeNow = () => JSON.stringify([
      host.state.connectionId.get() || 'local',
      host.state.profile.get() || 'default',
    ]);

    function ScopedPage() {
      const connection = useValue(host.state.connectionId) || 'local';
      const profile = useValue(host.state.profile) || 'default';
      const scope = JSON.stringify([connection, profile]);
      const current = () => !disposed && scopeNow() === scope;
      const keyFor = (path) => [...cache, connection, profile, path];

      function useRead(path, enabled = true) {
        return useQuery({
          queryKey: keyFor(path),
          enabled: enabled && current(),
          retry: false,
          gcTime: 0,
          // No previous/placeholder data: both scope and resource changes show loading.
          placeholderData: undefined,
          queryFn: async () => {
            if (!current()) throw new Error('Memory Manager scope changed');
            const result = await ctx.rest(path);
            if (!current()) throw new Error('Memory Manager scope changed');
            return result;
          },
        });
      }

      const api = {
        keyFor,
        read: (path) => ctx.rest(path),
        send: (path, method, body) => ctx.rest(path, { method, body }),
        setData: (path, updater) => queryClient.setQueryData(keyFor(path), updater),
        invalidate: () => queryClient.invalidateQueries({ queryKey: [...cache, connection, profile] }),
      };
      return jsx(Page, { useRead, api }, scope);
    }

    ctx.onDispose(() => {
      disposed = true;
      void queryClient.cancelQueries({ queryKey: cache });
      queryClient.removeQueries({ queryKey: cache });
    });

    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: '/memory-manager' }, render: () => jsx(ScopedPage, {}) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: '/memory-manager', label: 'Memory Manager', codicon: 'notebook' } },
      { id: 'open', area: PALETTE_AREA, data: {
        id: 'memory-manager.open',
        label: 'Open Memory Manager',
        keywords: ['memory', 'skills', 'editor', 'MEMORY.md', 'USER.md'],
        run: () => host.navigate('/memory-manager'),
      } },
    ]);
  },
};
