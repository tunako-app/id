import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { AppMark, useConfig } from '@tunako/react';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { useTeams, useUsers } from './AdminUsers';
import { messageOf, type User, useIdApi } from './api';
import { Avatar, ask, Dialog, ErrorText, Note, SelectField, TextField } from './ui';

interface AppRole {
  app: string;
  role: string;
}

export function Groups() {
  const api = useIdApi();
  const qc = useQueryClient();
  const config = useConfig();
  const teams = useTeams();
  const users = useUsers();
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const list = teams.data ?? [];
  const roles = useQueries({
    queries: list.map((t) => ({
      queryKey: ['app-roles', t.id],
      queryFn: () => api.get<AppRole[]>(`/api/teams/${t.id}/app-roles`),
    })),
  });
  const rolesOf = new Map(list.map((t, i) => [t.id, roles[i]?.data ?? []]));
  const current = list.find((t) => t.id === selected) ?? null;

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const t = await api.post<{ id: string }>('/api/teams', { name });
      await qc.invalidateQueries({ queryKey: ['teams'] });
      setSelected(t.id);
      setName('');
      setCreating(false);
    } catch (err) {
      setError(messageOf(err));
    }
  };
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Administration d'ID</p>
          <h1 className="id-title">Groupes</h1>
        </div>
        <button type="button" className="id-btn" onClick={() => setCreating(true)}>
          Créer un groupe manuel
        </button>
      </div>
      <div className="id-split">
        <section className="id-section" aria-labelledby="g-l">
          <h2 className="id-h2" id="g-l">
            Équipes et groupes
          </h2>
          <div className="id-table-wrap">
            <table className="id-table">
              <caption>Équipes et groupes</caption>
              <thead>
                <tr>
                  <th scope="col">Nom</th>
                  <th scope="col">Type</th>
                  <th scope="col">Origine</th>
                  <th scope="col">Membres</th>
                  <th scope="col">Applis ouvertes</th>
                </tr>
              </thead>
              <tbody>
                {list.map((t) => (
                  <tr key={t.id} aria-selected={t.id === selected}>
                    <td>
                      <button
                        type="button"
                        className="id-btn id-btn--link"
                        aria-current={t.id === selected ? 'true' : undefined}
                        onClick={() => setSelected(t.id)}
                      >
                        {t.name}
                      </button>
                    </td>
                    <td data-label="Type">
                      <span className={`id-badge ${t.origin === 'people' ? 'id-badge--info' : ''}`}>
                        {t.origin === 'people' ? 'Automatique' : 'Manuel'}
                      </span>
                    </td>
                    <td data-label="Origine">
                      {t.origin === 'people' ? (
                        <>
                          <AppMark app="people" size={16} /> People
                        </>
                      ) : (
                        'Créé à la main'
                      )}
                    </td>
                    <td data-label="Membres">{t.memberCount}</td>
                    <td data-label="Applis ouvertes">
                      {[...new Set((rolesOf.get(t.id) ?? []).map((r) => r.app))].join(', ') || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="id-small id-muted" style={{ margin: 0 }}>
            Les groupes automatiques sont déduits de l'équipe et du poste dans People et mis à jour à chaque
            changement. Les groupes manuels servent aux projets, à la comptabilité ou aux administrateurs.
          </p>
        </section>
        {current ? (
          <GroupDetail
            key={current.id}
            team={current}
            roles={rolesOf.get(current.id) ?? []}
            users={users.data ?? []}
            apps={Object.keys(config.apps).filter((a) => a !== 'hub')}
            peopleUrl={config.enabled.includes('people') ? config.apps.people : null}
            onDeleted={() => setSelected(null)}
          />
        ) : (
          <aside className="id-section">
            <p className="id-muted" style={{ margin: 0 }}>
              Choisissez un groupe pour voir ses membres, les applis ouvertes et les rôles accordés.
            </p>
          </aside>
        )}
      </div>
      <Dialog open={creating} title="Créer un groupe manuel" onClose={() => setCreating(false)}>
        <form className="id-stack" onSubmit={create}>
          <TextField label="Nom du groupe" value={name} onChange={setName} required autoFocus />
          <ErrorText error={error} />
          <div className="id-row">
            <button type="submit" className="id-btn id-btn--primary">
              Créer
            </button>
            <button type="button" className="id-btn" onClick={() => setCreating(false)}>
              Annuler
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}

function GroupDetail({
  team,
  roles,
  users,
  apps,
  peopleUrl,
  onDeleted,
}: {
  team: { id: string; name: string; origin: 'people' | 'manual'; peopleTeamUrn: string | null };
  roles: AppRole[];
  users: User[];
  apps: string[];
  peopleUrl: string | null;
  onDeleted: () => void;
}) {
  const api = useIdApi();
  const qc = useQueryClient();
  const members = useQuery({
    queryKey: ['members', team.id],
    queryFn: () => api.get<User[]>(`/api/teams/${team.id}/members`),
  });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<AppRole[]>(roles);
  const [add, setAdd] = useState('');
  const [error, setError] = useState<string | null>(null);
  const manual = team.origin === 'manual';
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await qc.invalidateQueries();
    } catch (e) {
      setError(messageOf(e));
    }
  };
  const inGroup = new Set((members.data ?? []).map((m) => m.id));
  return (
    <aside className="id-section" aria-label={`Détail du groupe ${team.name}`}>
      <div className="id-row">
        <span className={`id-badge ${manual ? '' : 'id-badge--info'}`}>
          {manual ? 'Manuel' : 'Automatique'}
        </span>
        {!manual ? <span className="id-badge">Origine People</span> : null}
      </div>
      <h2 className="id-title" style={{ fontSize: 24, lineHeight: '30px' }}>
        {team.name}
      </h2>
      <p className="id-muted" style={{ margin: 0 }}>
        {manual
          ? 'Les membres sont ajoutés à la main ici ou par SCIM.'
          : "Les membres suivent l'équipe dans People : on n'ajoute personne à la main ici."}
      </p>
      <ErrorText error={error} />
      <h3 className="id-h2">Applis ouvertes et rôles accordés</h3>
      {editing ? (
        <div className="id-stack">
          {draft.map((r, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: draft rows are edited in place and have no id yet
            <div className="id-row" key={`row-${r.app}-${i}`}>
              <select
                className="id-input id-input--small"
                style={{ width: 130 }}
                aria-label="Appli"
                value={r.app}
                onChange={(e) => setDraft(draft.map((d, j) => (j === i ? { ...d, app: e.target.value } : d)))}
              >
                {apps.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
              <input
                className="id-input id-input--small"
                style={{ width: 150 }}
                aria-label="Rôle"
                value={r.role}
                onChange={(e) =>
                  setDraft(draft.map((d, j) => (j === i ? { ...d, role: e.target.value } : d)))
                }
              />
              <button
                type="button"
                className="id-btn"
                aria-label="Retirer ce rôle"
                onClick={() => setDraft(draft.filter((_, j) => j !== i))}
              >
                ✕
              </button>
            </div>
          ))}
          <div className="id-row">
            <button
              type="button"
              className="id-btn"
              onClick={() => setDraft([...draft, { app: apps[0] ?? 'home', role: '' }])}
            >
              Ajouter un rôle
            </button>
            <button
              type="button"
              className="id-btn id-btn--primary"
              onClick={() =>
                run(async () => {
                  await api.put(
                    `/api/teams/${team.id}/app-roles`,
                    draft.filter((d) => d.role.trim()),
                  );
                  setEditing(false);
                })
              }
            >
              Enregistrer
            </button>
            <button type="button" className="id-btn" onClick={() => setEditing(false)}>
              Annuler
            </button>
          </div>
        </div>
      ) : (
        <ul className="id-list">
          {roles.map((r) => (
            <li key={`${r.app}:${r.role}`}>
              <span>
                <strong>{r.app}</strong> : {r.role}
              </span>
            </li>
          ))}
          {roles.length === 0 ? <li className="id-muted">Aucun rôle accordé.</li> : null}
        </ul>
      )}
      <h3 className="id-h2">Membres · {members.data?.length ?? 0}</h3>
      <ul className="id-list">
        {(members.data ?? []).map((m) => (
          <li key={m.id}>
            <Link to={`/admin/users/${m.id}`} className="id-person">
              <Avatar name={m.name} />
              <span>
                {m.name}
                <small>{m.status === 'disabled' ? 'Désactivé' : m.email}</small>
              </span>
            </Link>
            {manual ? (
              <button
                type="button"
                className="id-btn"
                aria-label={`Retirer ${m.name}`}
                onClick={() => run(() => api.del(`/api/teams/${team.id}/members/${m.id}`))}
              >
                Retirer
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {manual ? (
        <form
          className="id-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (add) run(() => api.put(`/api/teams/${team.id}/members/${add}`));
            setAdd('');
          }}
        >
          <SelectField
            label="Ajouter un membre"
            value={add}
            onChange={setAdd}
            options={[
              ['', 'Choisir…'],
              ...users
                .filter((u) => u.status !== 'disabled' && !inGroup.has(u.id))
                .map((u): [string, string] => [u.id, u.name]),
            ]}
          />
          <button type="submit" className="id-btn" disabled={!add}>
            Ajouter
          </button>
        </form>
      ) : null}
      <div className="id-actions">
        <button
          type="button"
          className="id-btn"
          onClick={() => {
            setDraft(roles);
            setEditing(true);
          }}
        >
          Modifier les rôles
        </button>
        {manual ? (
          <>
            <button
              type="button"
              className="id-btn"
              onClick={() => {
                const n = window.prompt('Nouveau nom', team.name);
                if (n) run(() => api.patch(`/api/teams/${team.id}`, { name: n }));
              }}
            >
              Renommer
            </button>
            <button
              type="button"
              className="id-btn id-btn--danger"
              onClick={() =>
                ask("Supprimer ce groupe ? Les partages donnés au groupe cessent de s'appliquer.") &&
                run(async () => {
                  await api.del(`/api/teams/${team.id}`);
                  onDeleted();
                })
              }
            >
              Supprimer
            </button>
          </>
        ) : peopleUrl && team.peopleTeamUrn ? (
          <a className="id-btn" href={`${peopleUrl}/r/${team.peopleTeamUrn}`}>
            <AppMark app="people" size={16} /> Ouvrir l'équipe dans People
          </a>
        ) : null}
      </div>
      {!manual ? (
        <Note>
          Un groupe automatique ne se renomme ni ne se supprime ici : il suit son équipe dans People.
        </Note>
      ) : null}
    </aside>
  );
}
