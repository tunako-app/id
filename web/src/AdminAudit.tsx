import { useInfiniteQuery } from '@tanstack/react-query';
import { AppMark } from '@tunako/react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useUsers } from './AdminUsers';
import { type AuditEvent, useIdApi } from './api';
import { dateTime, EVENT } from './format';
import { SelectField } from './ui';

interface Page {
  items: AuditEvent[];
  nextCursor: string | null;
}

const PERIODS: Array<[string, string]> = [
  ['1', '24 dernières heures'],
  ['7', '7 derniers jours'],
  ['30', '30 derniers jours'],
  ['0', 'Tout'],
];

/** What an event says in one line, from its detail. */
function detailOf(e: AuditEvent): string {
  const d = e.detail;
  const parts = [
    d.reason,
    d.method,
    d.device,
    d.name,
    d.kind,
    d.notice,
    d.change,
    d.teamId,
    d.clientId,
    d.importId,
  ].filter((x) => typeof x === 'string' && x);
  return parts.join(', ');
}

export function Audit() {
  const api = useIdApi();
  const users = useUsers();
  const [params, setParams] = useSearchParams();
  const [type, setType] = useState('');
  const [period, setPeriod] = useState('7');
  const subjectId = params.get('subjectId') ?? '';
  const name = new Map((users.data ?? []).map((u) => [u.id, u.name]));
  const query = useInfiniteQuery({
    queryKey: ['audit', subjectId, type, period],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const q = new URLSearchParams({ limit: '50' });
      if (subjectId) q.set('subjectId', subjectId);
      if (type) q.set('type', type);
      if (period !== '0') q.set('from', new Date(Date.now() - Number(period) * 86400_000).toISOString());
      if (pageParam) q.set('cursor', pageParam);
      return api.get<Page>(`/api/audit?${q}`);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = (query.data?.pages ?? []).flatMap((p) => p.items);
  const who = (id: string | null) => (id ? (name.get(id) ?? id) : 'Système');
  const exportJson = () => {
    const blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'journal-audit-tunako-id.json';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Administration d'ID</p>
          <h1 className="id-title">Journal d'audit</h1>
        </div>
        <div className="id-actions">
          <button type="button" className="id-btn" onClick={exportJson}>
            Exporter en JSON
          </button>
          <button type="button" className="id-btn" disabled title="Disponible avec Drive (V2)">
            <AppMark app="drive" size={16} /> Archive mensuelle dans Drive
          </button>
        </div>
      </div>
      <div className="id-filters">
        <SelectField
          label="Personne"
          value={subjectId}
          onChange={(v) => setParams(v ? { subjectId: v } : {})}
          options={[['', 'Toutes'], ...(users.data ?? []).map((u): [string, string] => [u.id, u.name])]}
        />
        <SelectField
          label="Type d'événement"
          value={type}
          onChange={setType}
          options={[['', 'Tous'], ...Object.entries(EVENT).map(([k, v]): [string, string] => [k, v])]}
        />
        <SelectField label="Période" value={period} onChange={setPeriod} options={PERIODS} />
      </div>
      <div className="id-table-wrap">
        <table className="id-table">
          <caption>Événements du journal d'audit</caption>
          <thead>
            <tr>
              <th scope="col">Date et heure</th>
              <th scope="col">Personne</th>
              <th scope="col">Événement</th>
              <th scope="col">Détail</th>
              <th scope="col">Origine</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}>
                <td>{dateTime(e.at)}</td>
                <td data-label="Personne">
                  {who(e.actorId ?? e.subjectId)}
                  {e.actorId && e.subjectId && e.actorId !== e.subjectId ? (
                    <small className="id-muted"> → {who(e.subjectId)}</small>
                  ) : null}
                </td>
                <td data-label="Événement">
                  {['sign-in-locked', 'sign-in-blocked', 'account-compromised'].includes(e.type) ? (
                    <span className="id-badge id-badge--warn">{EVENT[e.type]}</span>
                  ) : (
                    (EVENT[e.type] ?? e.type)
                  )}
                </td>
                <td data-label="Détail">{detailOf(e)}</td>
                <td data-label="Origine">{e.country ?? 'Console ID'}</td>
              </tr>
            ))}
            {rows.length === 0 && !query.isFetching ? (
              <tr>
                <td colSpan={5} className="id-muted">
                  Aucun événement pour ces filtres.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {query.hasNextPage ? (
        <div>
          <button
            type="button"
            className="id-btn"
            disabled={query.isFetchingNextPage}
            onClick={() => query.fetchNextPage()}
          >
            Charger la suite
          </button>
        </div>
      ) : null}
      <p className="id-small id-muted" style={{ margin: 0 }}>
        Conservé 12 mois en ligne, durée réglable, puis archive mensuelle en lecture seule dans Drive. Un
        compte supprimé reste dans le journal sous forme pseudonymisée.
      </p>
    </>
  );
}
