import { useMemo, useState } from 'react';
import { formatBytes, formatDuration, prettyBody, type NetworkEntry } from './data.ts';
import { Icon, Tag } from './ui.tsx';

type NetworkFilter = 'all' | 'errors' | `type:${string}`;

const RESOURCE_TYPE_ORDER = ['fetch', 'xhr', 'document', 'eventsource', 'ping'];

function compareResourceTypes(a: string, b: string): number {
  const ai = RESOURCE_TYPE_ORDER.indexOf(a);
  const bi = RESOURCE_TYPE_ORDER.indexOf(b);
  if (ai !== -1 && bi !== -1) return ai - bi;
  if (ai !== -1) return -1;
  if (bi !== -1) return 1;
  return a.localeCompare(b);
}

function matchesFilter(entry: NetworkEntry, filter: NetworkFilter, query: string): boolean {
  if (filter === 'errors' && entry.severity === 'ok') return false;
  if (filter.startsWith('type:') && entry.resourceType !== filter.slice('type:'.length)) return false;
  if (query === '') return true;
  const q = query.toLowerCase();
  return (
    entry.url.toLowerCase().includes(q) ||
    entry.method.toLowerCase().includes(q) ||
    (entry.status !== undefined && String(entry.status).includes(q)) ||
    (entry.error !== undefined && entry.error.toLowerCase().includes(q)) ||
    (entry.responseBody !== undefined && entry.responseBody.toLowerCase().includes(q)) ||
    (entry.resourceType !== undefined && entry.resourceType.toLowerCase().includes(q))
  );
}

/** Attempt-wide network waterfall/log tab with status/type filters, search, and expandable JSON bodies. */
export function NetworkPanel({ entries }: { entries: readonly NetworkEntry[] }) {
  const [filter, setFilter] = useState<NetworkFilter>('all');
  const [query, setQuery] = useState('');

  const tabs = useMemo(() => {
    let errors = 0;
    const byType = new Map<string, number>();
    for (const entry of entries) {
      if (entry.severity !== 'ok') errors += 1;
      if (entry.resourceType !== undefined) byType.set(entry.resourceType, (byType.get(entry.resourceType) ?? 0) + 1);
    }
    const typeTabs = [...byType.entries()]
      .toSorted(([a], [b]) => compareResourceTypes(a, b))
      .map(([resourceType, count]) => ({ id: `type:${resourceType}` as const, label: resourceType, count }));
    return [
      { id: 'all' as const, label: 'all', count: entries.length },
      ...(errors > 0 ? [{ id: 'errors' as const, label: 'errors', count: errors }] : []),
      ...typeTabs,
    ];
  }, [entries]);

  const activeFilter: NetworkFilter = tabs.some((tab) => tab.id === filter) ? filter : 'all';
  const visible = useMemo(() => entries.filter((entry) => matchesFilter(entry, activeFilter, query.trim())), [entries, activeFilter, query]);
  const maxDuration = useMemo(() => Math.max(1, ...entries.map((entry) => entry.durationMs)), [entries]);

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-x-e2e-4 gap-y-e2e-2 border-b border-shade-800 pb-e2e-2">
        <div role="group" aria-label="Filter network requests" className="flex flex-wrap items-center gap-x-e2e-4 gap-y-e2e-1">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={activeFilter === tab.id}
              className="e2e-action group flex items-baseline gap-e2e-1"
              onClick={() => setFilter(tab.id)}
            >
              <span>{tab.label}</span>
              <span className="text-shade-500 group-aria-pressed:text-shade-100">{tab.count}</span>
            </button>
          ))}
        </div>
        <label className="relative ml-auto flex w-full items-center sm:w-80">
          <span className="pointer-events-none absolute left-e2e-2 text-shade-500">
            <Icon name="search" />
          </span>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="filter url, status, body"
            aria-label="Filter network requests"
            className="e2e-search pl-e2e-6"
          />
        </label>
      </div>

      {visible.length === 0 ? (
        <p role="status" className="type-caption py-e2e-4 text-center text-shade-500">
          no matching network requests.
        </p>
      ) : (
        <ol className="flex flex-col">
          {visible.map((entry) => (
            <NetworkRow key={entry.id} entry={entry} maxDuration={maxDuration} />
          ))}
        </ol>
      )}
    </div>
  );
}

function NetworkRow({ entry, maxDuration }: { entry: NetworkEntry; maxDuration: number }) {
  const [open, setOpen] = useState(entry.severity !== 'ok' && entry.responseBody !== undefined);
  const statusTone = entry.severity === 'error' ? 'failed' : entry.severity === 'warning' ? 'flaky' : 'passed';
  const statusLabel =
    entry.status !== undefined && entry.error !== undefined
      ? `${entry.status} ERR`
      : entry.error !== undefined
        ? 'ERR'
        : entry.status === undefined
          ? '—'
          : String(entry.status);
  const barPercent = Math.max(4, Math.min(100, Math.round((entry.durationMs / maxDuration) * 100)));
  const barColor = entry.severity === 'error' ? 'bg-status-failed/60' : entry.severity === 'warning' ? 'bg-status-flaky/60' : 'bg-mint/50';
  const formattedBody = useMemo(() => (entry.responseBody === undefined ? undefined : prettyBody(entry.responseBody)), [entry.responseBody]);
  const meta = [
    `+${formatDuration(entry.offsetMs)}`,
    `step ${entry.stepNumber} (${entry.stepApi})`,
    entry.resourceType,
    entry.contentType,
    entry.responseBytes === undefined ? undefined : formatBytes(entry.responseBytes),
  ].filter((part): part is string => part !== undefined && part !== '');

  return (
    <li className="border-b border-shade-800">
      <div className="flex items-center gap-e2e-2 px-e2e-1 py-e2e-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-e2e-1 text-left"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <span className="text-shade-600">
            <Icon name={open ? 'disclosure-open' : 'disclosure-closed'} />
          </span>
          <span className="inline-flex w-11 shrink-0">
            <Tag tone={statusTone} align="start">
              {statusLabel}
            </Tag>
          </span>
          {entry.method === '' ? null : <span className="type-code-s w-14 shrink-0 text-shade-400">{entry.method}</span>}
          <span className="type-code-s min-w-0 truncate text-shade-200" title={entry.url}>
            {entry.shortUrl}
          </span>
          {entry.count > 1 ? <Tag>×{entry.count}</Tag> : null}
        </button>
        {entry.actor === undefined ? null : <Tag>{entry.actor}</Tag>}
        <span className="type-caption hidden w-16 shrink-0 text-right tabular-nums text-shade-500 sm:inline">step {entry.stepNumber}</span>
        <span className="type-caption hidden w-16 shrink-0 text-right tabular-nums text-shade-500 sm:inline">
          {entry.responseBytes === undefined ? '—' : formatBytes(entry.responseBytes)}
        </span>
        <div className="hidden w-16 shrink-0 items-center sm:flex" aria-hidden>
          <div className="h-1 w-full bg-shade-800">
            <div className={`h-full ${barColor}`} style={{ width: `${barPercent}%` }} />
          </div>
        </div>
        <span className="type-caption w-14 shrink-0 text-right tabular-nums text-shade-400">{formatDuration(entry.durationMs)}</span>
      </div>
      {open ? (
        <div className="flex flex-col gap-e2e-1 pr-e2e-1 pb-e2e-2 pl-e2e-6">
          <p className="type-code-s break-all text-shade-300">{entry.url}</p>
          <p className="type-caption text-shade-500">{meta.join(' · ')}</p>
          {entry.error === undefined ? null : <p className="type-code-s text-status-failed">{entry.error}</p>}
          {formattedBody === undefined ? null : (
            <pre className="type-code-s e2e-panel max-h-64 overflow-auto p-e2e-2 whitespace-pre-wrap text-shade-300">{formattedBody}</pre>
          )}
        </div>
      ) : null}
    </li>
  );
}
