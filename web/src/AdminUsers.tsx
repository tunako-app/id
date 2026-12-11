import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useConfig } from '@tunako/react';
import { type FormEvent, useState } from 'react';
import { Link, useParams } from 'react-router';
import { type AuditEvent, messageOf, type Session, type Team, type User, useIdApi } from './api';
import { dateTime, EVENT, when } from './format';
import { Avatar, ask, Dialog, ErrorText, Note, SelectField, StatusBadge, TextField } from './ui';

export const useUsers = () => {
  const api = useIdApi();
  return useQuery({ queryKey: ['users'], queryFn: () => api.get<User[]>('/api/users?status=all') });
};
export const useTeams = () => {
  const api = useIdApi();
  return useQuery({ queryKey: ['teams'], queryFn: () => api.get<Team[]>('/api/teams') });
};

const source = (u: User) => (u.employeeUrn ? 'People' : 'Créé à la main');

export function Users() {
  const users = useUsers();
  const teams = useTeams();
  const config = useConfig();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('all');
  const [src, setSrc] = useState('all');
  const [dialog, setDialog] = useState<null | 'service' | 'admin'>(null);
  const all = users.data ?? [];
  const teamName = new Map((teams.data ?? []).map((t) => [t.id, t.name]));
  const shown = all.filter(
    (u) =>
      (status === 'all' || u.status === status) &&
      (src === 'all' || (src === 'people' ? !!u.employeeUrn : !u.employeeUrn)) &&
      `${u.name} ${u.email} ${u.teamIds.map((t) => teamName.get(t) ?? '').join(' ')}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const persons = all.filter((u) => u.employeeUrn);
  const manual = all.filter((u) => !u.employeeUrn);
  const suspended = all.filter((u) => u.status === 'disabled' && u.disabledReason === 'suspended');
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Administration d'ID</p>
          <h1 className="id-title">Utilisateurs</h1>
        </div>
        <div className="id-actions">
          <button type="button" className="id-btn" onClick={() => setDialog('service')}>
            Créer un compte de service
          </button>
          <button type="button" className="id-btn" onClick={() => setDialog('admin')}>
            Créer le compte de secours
          </button>
        </div>
      </div>
      <Note>
        <strong>People est la source des comptes.</strong> Un compte de personne est créé à la validation
        d'une arrivée dans People et désactivé à son départ : il n'y a pas de bouton « Nouvel utilisateur »
        ici. Seuls l'administrateur de secours et les comptes de service se créent à la main, ils sont
        signalés et journalisés.{' '}
        {config.enabled.includes('people') ? <a href={`${config.apps.people}/`}>Ouvrir People</a> : null}
      </Note>
      <div className="id-stats">
        <span className="id-badge">
          {persons.length} compte{persons.length > 1 ? 's' : ''} de personne{persons.length > 1 ? 's' : ''}
        </span>
        <span className="id-badge">
          {manual.length} compte{manual.length > 1 ? 's' : ''} créé{manual.length > 1 ? 's' : ''} à la main
        </span>
        <span className={`id-badge ${suspended.length ? 'id-badge--warn' : ''}`}>
          {suspended.length} suspendu{suspended.length > 1 ? 's' : ''}
        </span>
      </div>
      <div className="id-filters">
        <TextField
          label="Rechercher un compte"
          value={q}
          onChange={setQ}
          small
          hint="Nom, adresse ou équipe"
        />
        <SelectField
          label="Statut"
          value={status}
          onChange={setStatus}
          options={[
            ['all', 'Tous les statuts'],
            ['active', 'Actif'],
            ['planned', 'Planifié'],
            ['disabled', 'Désactivé'],
          ]}
        />
        <SelectField
          label="Source"
          value={src}
          onChange={setSrc}
          options={[
            ['all', 'Toutes les sources'],
            ['people', 'People'],
            ['manual', 'Créé à la main'],
          ]}
        />
      </div>
      <div className="id-table-wrap">
        <table className="id-table">
          <caption>Comptes Tunako ID</caption>
          <thead>
            <tr>
              <th scope="col">Personne</th>
              <th scope="col">Statut</th>
              <th scope="col">Source</th>
              <th scope="col">Dernière connexion</th>
              <th scope="col">
                <span className="tk-sr-only">Fiche</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.id}>
                <td>
                  <Link className="id-person" to={`/admin/users/${u.id}`}>
                    <Avatar name={u.name} />
                    <span>
                      {u.name}
                      <small>{u.teamIds.map((t) => teamName.get(t) ?? t).join(', ') || u.email}</small>
                    </span>
                  </Link>
                </td>
                <td data-label="Statut">
                  <StatusBadge user={u} />
                </td>
                <td data-label="Source">
                  {u.kind === 'service'
                    ? 'Compte de service'
                    : u.kind === 'guest'
                      ? 'Invité (People)'
                      : source(u)}
                </td>
                <td data-label="Dernière connexion">
                  {u.status === 'planned' && u.startsAt
                    ? `Jamais · arrivée le ${new Date(u.startsAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}`
                    : when(u.lastSignInAt)}
                </td>
                <td>
                  <Link
                    className="id-btn"
                    to={`/admin/users/${u.id}`}
                    aria-label={`Ouvrir la fiche de ${u.name}`}
                  >
                    Ouvrir
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ManualDialog
        kind={dialog}
        onClose={() => setDialog(null)}
        admins={all.filter((u) => u.role === 'admin' && u.status === 'active')}
      />
    </>
  );
}

function ManualDialog({
  kind,
  onClose,
  admins,
}: {
  kind: null | 'service' | 'admin';
  onClose: () => void;
  admins: User[];
}) {
  const api = useIdApi();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [owner, setOwner] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api.send(
        'POST',
        '/api/users',
        kind === 'admin' ? { kind, name, email } : { kind, name, ownerId: owner || admins[0]?.id },
      );
      await qc.invalidateQueries({ queryKey: ['users'] });
      setName('');
      setEmail('');
      onClose();
    } catch (err) {
      setError(messageOf(err));
    }
  };
  return (
    <Dialog
      open={kind !== null}
      title={kind === 'admin' ? 'Créer le compte de secours' : 'Créer un compte de service'}
      onClose={onClose}
    >
      <form className="id-stack" onSubmit={submit}>
        <p className="id-muted" style={{ margin: 0 }}>
          {kind === 'admin'
            ? "Un administrateur qui n'a pas de fiche People. Il reçoit un lien pour créer sa passkey (écrit dans le journal du serveur)."
            : 'Un compte non humain pour une appli ou un script, sans connexion interactive. Un responsable est obligatoire.'}
        </p>
        <TextField label="Nom" value={name} onChange={setName} required autoFocus />
        {kind === 'admin' ? (
          <TextField label="Adresse" type="email" value={email} onChange={setEmail} required />
        ) : (
          <SelectField
            label="Responsable"
            value={owner || admins[0]?.id || ''}
            onChange={setOwner}
            options={admins.map((a) => [a.id, a.name])}
          />
        )}
        <ErrorText error={error} />
        <div className="id-row">
          <button type="submit" className="id-btn id-btn--primary">
            Créer
          </button>
          <button type="button" className="id-btn" onClick={onClose}>
            Annuler
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function UserDetail() {
  const { id = '' } = useParams();
  const api = useIdApi();
  const qc = useQueryClient();
  const config = useConfig();
  const user = useQuery({ queryKey: ['user', id], queryFn: () => api.get<User>(`/api/users/${id}`) });
  const teams = useTeams();
  const sessions = useQuery({
    queryKey: ['user-sessions', id],
    queryFn: () => api.get<Session[]>(`/api/users/${id}/sessions`),
  });
  const log = useQuery({
    queryKey: ['user-log', id],
    queryFn: () => api.get<{ items: AuditEvent[] }>(`/api/audit?subjectId=${id}&limit=6`),
  });
  const [error, setError] = useState<string | null>(null);
  const [addTo, setAddTo] = useState('');
  const [aliases, setAliases] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries();
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(messageOf(e));
    }
  };
  const u = user.data;
  if (!u) return user.isError ? <Note tone="warn">Compte introuvable.</Note> : null;
  const team = new Map((teams.data ?? []).map((t) => [t.id, t]));
  const manualTeams = (teams.data ?? []).filter((t) => t.origin === 'manual' && !u.teamIds.includes(t.id));
  const fromPeople = !!u.employeeUrn;
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">
            <Link to="/admin/users">Utilisateurs</Link> / {u.name}
          </p>
          <div className="id-row">
            <Avatar name={u.name} />
            <h1 className="id-title">{u.name}</h1>
            <StatusBadge user={u} />
            <span className="id-badge id-badge--info">
              {fromPeople ? 'People' : u.kind === 'service' ? 'Compte de service' : 'Créé à la main'}
            </span>
            <span className="id-small id-muted">Dernière connexion {when(u.lastSignInAt)}</span>
          </div>
        </div>
        <div className="id-actions">
          {u.status === 'disabled' ? (
            <button
              type="button"
              className="id-btn"
              onClick={() => run(() => api.send('POST', `/api/users/${u.id}/enable`))}
            >
              Réactiver
            </button>
          ) : (
            <>
              <button
                type="button"
                className="id-btn"
                onClick={() =>
                  run(() => api.send('POST', `/api/users/${u.id}/disable`, { reason: 'suspended' }))
                }
              >
                Suspendre le compte
              </button>
              <button
                type="button"
                className="id-btn"
                onClick={() =>
                  ask('Désactiver ce compte ?') &&
                  run(() => api.send('POST', `/api/users/${u.id}/disable`, { reason: 'admin' }))
                }
              >
                Désactiver
              </button>
            </>
          )}
          <button
            type="button"
            className="id-btn id-btn--danger"
            onClick={() =>
              ask(
                'Déclarer ce compte compromis ? Les sessions et les passkeys sont révoquées tout de suite.',
              ) && run(() => api.send('POST', `/api/users/${u.id}/compromised`))
            }
          >
            Compte compromis
          </button>
        </div>
      </div>
      <ErrorText error={error} />

      <section className="id-section" aria-labelledby="k-id">
        <h2 className="id-h2" id="k-id">
          Identité
        </h2>
        <ul className="id-list">
          <li>
            <span className="id-muted">Adresse principale</span>
            <span>{u.email}</span>
          </li>
          <li>
            <span className="id-muted">Alias</span>
            <form
              className="id-row"
              onSubmit={(e) => {
                e.preventDefault();
                run(() =>
                  api.send('PUT', `/api/users/${u.id}/aliases`, {
                    aliases: (aliases ?? u.aliases.join(','))
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  }),
                );
              }}
            >
              <input
                className="id-input id-input--small"
                aria-label="Alias"
                style={{ width: 280 }}
                value={aliases ?? u.aliases.join(', ')}
                onChange={(e) => setAliases(e.target.value)}
                placeholder="alias@domaine-verifie.fr"
              />
              <button type="submit" className="id-btn">
                Enregistrer
              </button>
            </form>
          </li>
          <li>
            <span className="id-muted">Langue, fuseau</span>
            <span>
              {u.locale === 'fr' ? 'Français' : u.locale} · {u.timezone}
            </span>
          </li>
          <li>
            <span className="id-muted">Rôle</span>
            <span className="id-row">
              {u.role === 'admin' ? 'Administrateur' : 'Membre'}
              <button
                type="button"
                className="id-btn"
                onClick={() =>
                  run(() =>
                    api.send('PATCH', `/api/users/${u.id}`, {
                      role: u.role === 'admin' ? 'member' : 'admin',
                    }),
                  )
                }
              >
                {u.role === 'admin' ? 'Retirer le rôle' : 'Rendre administrateur'}
              </button>
            </span>
          </li>
          {fromPeople ? (
            <li>
              <span className="id-muted">Fiche People</span>
              {config.enabled.includes('people') ? (
                <a href={`${config.apps.people}/r/${u.employeeUrn}`}>Ouvrir la fiche</a>
              ) : (
                <span>{u.employeeUrn}</span>
              )}
            </li>
          ) : null}
          {u.ownerId ? (
            <li>
              <span className="id-muted">Responsable</span>
              <Link to={`/admin/users/${u.ownerId}`}>{u.ownerId}</Link>
            </li>
          ) : null}
          {u.expiresAt ? (
            <li>
              <span className="id-muted">Le compte se termine</span>
              <span className="id-row">
                {new Date(u.expiresAt).toLocaleDateString('fr-FR')}
                <button
                  type="button"
                  className="id-btn"
                  onClick={() => {
                    const d = window.prompt('Nouvelle date de fin (AAAA-MM-JJ)', '');
                    if (d)
                      run(() =>
                        api.send('POST', `/api/users/${u.id}/extend`, {
                          expiresAt: new Date(`${d}T23:59:59Z`).toISOString(),
                        }),
                      );
                  }}
                >
                  Prolonger
                </button>
              </span>
            </li>
          ) : null}
        </ul>
      </section>

      <section className="id-section" aria-labelledby="k-gr">
        <div className="id-section__head">
          <h2 className="id-h2" id="k-gr">
            Équipes et groupes
          </h2>
          <form
            className="id-row"
            onSubmit={(e) => {
              e.preventDefault();
              if (addTo) run(() => api.send('PUT', `/api/teams/${addTo}/members/${u.id}`));
              setAddTo('');
            }}
          >
            <select
              className="id-input id-input--small"
              aria-label="Groupe manuel"
              style={{ width: 220 }}
              value={addTo}
              onChange={(e) => setAddTo(e.target.value)}
            >
              <option value="">Ajouter à un groupe…</option>
              {manualTeams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <button type="submit" className="id-btn" disabled={!addTo}>
              Ajouter
            </button>
          </form>
        </div>
        <ul className="id-list">
          {u.teamIds.map((tid) => {
            const t = team.get(tid);
            return (
              <li key={tid}>
                <span className="id-list__what">
                  <strong>{t?.name ?? tid}</strong>
                  <span className="id-small id-muted">
                    {t?.origin === 'people' ? 'Automatique, équipe People' : 'Manuel'}
                  </span>
                </span>
                {t?.origin === 'manual' ? (
                  <button
                    type="button"
                    className="id-btn"
                    onClick={() => run(() => api.send('DELETE', `/api/teams/${tid}/members/${u.id}`))}
                  >
                    Retirer
                  </button>
                ) : null}
              </li>
            );
          })}
          {u.teamIds.length === 0 ? <li className="id-muted">Aucun groupe.</li> : null}
        </ul>
      </section>

      <section className="id-section" aria-labelledby="k-jr">
        <div className="id-section__head">
          <h2 className="id-h2" id="k-jr">
            Journal récent
          </h2>
          <Link to={`/admin/audit?subjectId=${u.id}`}>Voir tout le journal</Link>
        </div>
        <ul className="id-list">
          {(log.data?.items ?? []).map((e) => (
            <li key={e.id}>
              <span>
                {EVENT[e.type] ?? e.type}
                {e.country ? `, ${e.country}` : ''}
              </span>
              <span className="id-muted id-small">{dateTime(e.at)}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="id-section" aria-labelledby="k-pk">
        <div className="id-section__head">
          <h2 className="id-h2" id="k-pk">
            Passkeys
          </h2>
          <button
            type="button"
            className="id-btn"
            onClick={() =>
              ask(
                'Révoquer toutes les passkeys et envoyer un lien de ré-enrôlement valable une heure ? Vérifiez la personne hors ligne avant.',
              ) && run(() => api.send('POST', `/api/users/${u.id}/passkeys/reset`))
            }
          >
            Réinitialiser les passkeys
          </button>
        </div>
        <p className="id-muted" style={{ margin: 0 }}>
          Après vérification hors ligne, la réinitialisation révoque les passkeys et les sessions ; le lien de
          ré-enrôlement est écrit dans le journal du serveur (<code>npm run enrol</code> en imprime un).
        </p>
      </section>

      <section className="id-section" aria-labelledby="k-ss">
        <div className="id-section__head">
          <h2 className="id-h2" id="k-ss">
            Sessions
          </h2>
          <button
            type="button"
            className="id-btn"
            onClick={() => run(() => api.send('DELETE', `/api/users/${u.id}/sessions`))}
          >
            Révoquer toutes
          </button>
        </div>
        <ul className="id-list">
          {(sessions.data ?? []).map((s) => (
            <li key={s.id}>
              <span>
                {s.device ?? 'Appareil inconnu'}
                {s.country ? `, ${s.country}` : ''}
              </span>
              <span className="id-muted id-small">{when(s.lastSeenAt)}</span>
            </li>
          ))}
          {(sessions.data ?? []).length === 0 ? <li className="id-muted">Aucune session.</li> : null}
        </ul>
      </section>

      {fromPeople ? (
        <Note>
          Le compte vient de People : pour changer son équipe ou le désactiver à une date, passez par sa fiche
          People. « Suspendre » coupe l'accès tout de suite sans toucher à la fiche.
        </Note>
      ) : null}
    </>
  );
}
