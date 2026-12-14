// Test-only SDK boundary for Memory Manager (not shipped with the plugin).
// Mirrors the signatures of the Desktop UI kit components the plugin imports.
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

export const ROUTES_AREA = 'routes';
export const SIDEBAR_NAV_AREA = 'sidebar.nav';
export const PALETTE_AREA = 'palette';

function atom(value) {
  const listeners = new Set();
  return {
    get: () => value,
    set(next) { if (Object.is(value, next)) return; value = next; listeners.forEach(fn => fn()); },
    listen(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

export const host = {
  state: { connectionId: atom('local'), profile: atom('default') },
  notifications: [],
  navigate() {},
  notify(payload) { host.notifications.push(payload); },
};
export const useValue = store => useSyncExternalStore(store.listen, store.get);

// --- tiny React-Query stand-in: cache, refetch, setQueryData, invalidateQueries
const cache = new Map();
let activeCount = 0;

function runEntry(entry) {
  if (!entry.enabled || typeof entry.queryFn !== 'function') return Promise.resolve();
  entry.isFetching = true;
  entry.cancelled = false;
  return Promise.resolve()
    .then(() => entry.queryFn())
    .then(data => {
      if (entry.cancelled) return;
      Object.assign(entry, { data, isPending: false, isError: false, error: undefined });
    }, error => {
      if (entry.cancelled) return;
      Object.assign(entry, { error, isError: true, isPending: false });
    })
    .finally(() => {
      entry.isFetching = false;
      entry.listeners.forEach(fn => fn());
    });
}

export function useQuery(options) {
  const key = JSON.stringify(options.queryKey);
  const [, update] = useState(0);
  let entry = cache.get(key);
  if (!entry) {
    entry = { key, data: undefined, isPending: true, isError: false, error: undefined, listeners: new Set(), started: false, isFetching: false };
    cache.set(key, entry);
  }
  entry.queryFn = options.queryFn;
  entry.enabled = Boolean(options.enabled);
  useEffect(() => {
    const listener = () => update(n => n + 1);
    entry.listeners.add(listener);
    activeCount += 1;
    if (entry.enabled && !entry.started) { entry.started = true; void runEntry(entry); }
    return () => { entry.listeners.delete(listener); activeCount -= 1; };
  }, [key, entry.enabled]);
  return {
    data: entry.data,
    isPending: entry.isPending,
    isError: entry.isError,
    error: entry.error,
    isFetching: entry.isFetching,
    refetch: () => runEntry(entry),
  };
}

export const queryClient = {
  cancelQueries() { for (const entry of cache.values()) entry.cancelled = true; return Promise.resolve(); },
  removeQueries() { cache.clear(); },
  setQueryData(key, updater) {
    const entry = cache.get(JSON.stringify(key));
    if (!entry) return undefined;
    entry.data = typeof updater === 'function' ? updater(entry.data) : updater;
    entry.isPending = false;
    entry.isError = false;
    entry.error = undefined;
    entry.listeners.forEach(fn => fn());
    return entry.data;
  },
  invalidateQueries({ queryKey } = {}) {
    const prefix = queryKey ? JSON.stringify(queryKey) : null;
    const jobs = [];
    for (const entry of cache.values()) {
      if (prefix) {
        const head = prefix.slice(0, -1);
        if (!(entry.key === prefix || entry.key.startsWith(head + ','))) continue;
      }
      if (entry.listeners.size > 0 && entry.enabled) jobs.push(runEntry(entry));
    }
    return Promise.all(jobs);
  },
};

// --- UI kit stand-ins
export function Button({ variant, size, children, ...props }) {
  if (!['outline', 'secondary', 'ghost', undefined, 'destructive', 'destructiveOutline', 'default'].includes(variant)) {
    throw Error(`Unsupported Button variant: ${variant}`);
  }
  return React.createElement('button', props, children);
}
export function Input({ value, onChange, placeholder, disabled, 'aria-label': label }) {
  return React.createElement('input', {
    value: value ?? '', placeholder, disabled, 'aria-label': label,
    onChange: event => onChange && onChange(event),
  });
}
export function Textarea({ value, onChange, disabled, placeholder, 'aria-label': label, onScroll, style, className }) {
  return React.createElement('textarea', {
    value: value ?? '', disabled, placeholder, 'aria-label': label, onScroll, style, className,
    onChange: event => onChange && onChange(event),
  });
}
export const Badge = ({ children }) => React.createElement('span', { 'data-badge': '' }, children);
export const Codicon = ({ name }) => React.createElement('i', { 'aria-hidden': 'true', 'data-codicon': name });
export const Skeleton = props => React.createElement('div', props);
export const EmptyState = ({ title, description, action }) => React.createElement('div', null,
  React.createElement('strong', null, title), React.createElement('p', null, description), action);
export const ErrorState = ({ title, description, children }) => React.createElement('div', { role: 'alert' },
  React.createElement('h2', null, title), React.createElement('p', null, description), children);
export function SearchField({ placeholder, value, onChange, 'aria-label': label }) {
  return React.createElement('input', {
    placeholder, value: value ?? '', 'aria-label': label,
    onChange: event => onChange(event.target.value),
  });
}
export function SegmentedControl({ options, value, onChange, className }) {
  return React.createElement('div', { className },
    options.map(option => React.createElement('button', {
      key: option.id, type: 'button', 'aria-pressed': option.id === value ? 'true' : 'false',
      onClick: () => onChange(option.id),
    }, option.label)));
}
export function Switch({ checked, onCheckedChange, 'aria-label': label }) {
  return React.createElement('button', {
    role: 'switch', type: 'button', 'aria-checked': checked ? 'true' : 'false', 'aria-label': label,
    onClick: () => onCheckedChange && onCheckedChange(!checked),
  });
}
export function ConfirmDialog({ open, onClose, onConfirm, title, description, confirmLabel = 'Confirm', cancelLabel = 'Cancel' }) {
  const [error, setError] = useState(null);
  if (!open) return null;
  return React.createElement('div', { role: 'dialog' },
    React.createElement('div', null, title),
    React.createElement('div', null, description),
    error ? React.createElement('div', { role: 'alert' }, String(error.message || error)) : null,
    React.createElement('button', { type: 'button', onClick: () => onClose() }, cancelLabel),
    React.createElement('button', {
      type: 'button',
      onClick: async () => {
        try { setError(null); await onConfirm(); onClose(); } catch (err) { setError(err); }
      },
    }, confirmLabel));
}
export function Dialog({ open, children }) { return open ? React.createElement(React.Fragment, null, children) : null; }
export const DialogContent = ({ children }) => React.createElement('div', { role: 'dialog' }, children);
export const DialogHeader = ({ children }) => React.createElement('div', null, children);
export const DialogTitle = ({ children }) => React.createElement('h2', null, children);
export const DialogDescription = ({ children }) => React.createElement('p', null, children);
export const DialogFooter = ({ children }) => React.createElement('div', null, children);

export function MessageTextContent({ text, media, previewOnly }) {
  return React.createElement('div', { 'data-md-preview-content': '', 'data-media': media ? 'on' : 'off', 'data-preview-only': previewOnly ? 'on' : 'off' }, text);
}
