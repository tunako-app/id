import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useConfig } from '@tunako/react';
import { type FormEvent, useState } from 'react';
import { useUsers } from './AdminUsers';
import { type AuditEvent, messageOf, useIdApi } from './api';
import { dateTime, EVENT, when } from './format';
import { ask, Dialog, ErrorText, Note, TextField } from './ui';

interface ScimToken {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}
interface Client {
  clientId: string;
  name: string;
  kind: 'tunako' | 'third-party';
  app: string | null;
  redirectUris: string[];
}
interface Saml {
  id: string;
  name: string;
  entityId: string;
  acsUrl: string;
}
interface Domain {
  id: string;
  name: string;
  status: 'pending' | 'verified';
  primary: boolean;
  verification: { name: string; value: string };
}
interface Entra {
  enabled: boolean;
  tenantId: string;
  clientId: string;
  intervalMinutes: number;
  coexistenceUntil: string | null;
  clientSecretSet: boolean;
  lastRunAt: string | null;
  lastImportId: string | null;
  cutOverAt: string | null;
}
interface Cutover {
  cutOverAt: string;
  doneBy?: string;
  unmigrated: Array<{ entraId: string; name: string; email: string | null; reason?: string }>;
}

/** Where accounts come from and how ID is wired to the rest: People, SCIM, Entra, OIDC and SAML clients, domains. */
export function Sources() {
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Administration d'ID</p>
          <h1 className="id-title">Sources et synchronisation</h1>
        </div>
      </div>
      <Note>
        <strong>Les comptes de personnes viennent de People.</strong> Pendant la migration, Entra alimente
        People par synchronisation rejouée, puis on coupe.
      </Note>
      <PeopleSource />
      <ScimSection />
      <EntraSection />
      <ClientsSection />
      <DomainsSection />
    </>
  );
}

function PeopleSource() {
  const api = useIdApi();
  const config = useConfig();
  const users = useUsers();
  const events = useQuery({
    queryKey: ['sync-log'],
    queryFn: async () =>
      (await api.get<{ items: AuditEvent[] }>('/api/audit?limit=60')).items
        .filter((e) =>
          ['user-created', 'user-disabled', 'user-enabled', 'group-created', 'group-changed'].includes(
            e.type,
          ),
        )
        .slice(0, 5),
  });
  const all = users.data ?? [];
  const people = all.filter((u) => u.employeeUrn);
  const month = new Date().toISOString().slice(0, 7);
  return (
    <section className="id-section" aria-labelledby="s-pe">
      <div className="id-section__head">
        <div className="id-row">
          <h2 className="id-h2" id="s-pe">
            People, source des comptes
          </h2>
          <span className="id-badge id-badge--ok">
            {config.enabled.includes('people') ? 'Synchronisé' : 'People non activé'}
          </span>
        </div>
        {config.enabled.includes('people') ? (
          <a className="id-btn" href={config.apps.people}>
            Ouvrir People
          </a>
        ) : null}
      </div>
      {!config.enabled.includes('people') ? (
        <Note tone="warn">
          Sans People, les groupes deviennent manuels et la console crée et ferme les comptes à la main.
        </Note>
      ) : null}
      <dl className="id-stats" style={{ margin: 0 }}>
        <span className="id-badge">Comptes : {people.length}</span>
        <span className="id-badge">
          Créés ce mois : {people.filter((u) => u.startsAt?.startsWith(month)).length}
        </span>
        <span className="id-badge">
          Suspendus : {all.filter((u) => u.disabledReason === 'suspended').length}
        </span>
      </dl>
      <ul className="id-list">
        {(events.data ?? []).map((e) => (
          <li key={e.id}>
            <span>{EVENT[e.type] ?? e.type}</span>
            <span className="id-muted id-small">{dateTime(e.at)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ScimSection() {
  const api = useIdApi();
  const qc = useQueryClient();
  const tokens = useQuery({ queryKey: ['scim'], queryFn: () => api.get<ScimToken[]>('/api/scim/tokens') });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [days, setDays] = useState('365');
  const [value, setValue] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const expiresAt = days ? new Date(Date.now() + Number(days) * 86400_000).toISOString() : null;
      const made = await api.send<{ token: string }>('POST', '/api/scim/tokens', { name, expiresAt });
      setValue(made.token);
      setName('');
      await qc.invalidateQueries({ queryKey: ['scim'] });
    } catch (err) {
      setError(messageOf(err));
    }
  };
  return (
    <section className="id-section" aria-labelledby="s-sc">
      <div className="id-section__head">
        <h2 className="id-h2" id="s-sc">
          Jetons SCIM
        </h2>
        <button
          type="button"
          className="id-btn"
          onClick={() => {
            setValue(null);
            setOpen(true);
          }}
        >
          Créer un jeton
        </button>
      </div>
      <div className="id-table-wrap">
        <table className="id-table">
          <caption>Jetons SCIM</caption>
          <thead>
            <tr>
              <th scope="col">Nom</th>
              <th scope="col">Expire</th>
              <th scope="col">Dernier usage</th>
              <th scope="col">
                <span className="tk-sr-only">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(tokens.data ?? []).map((t) => (
              <tr key={t.id}>
                <td>
                  <strong>{t.name}</strong>
                </td>
                <td data-label="Expire">
                  {t.expiresAt ? new Date(t.expiresAt).toLocaleDateString('fr-FR') : 'Jamais'}
                </td>
                <td data-label="Dernier usage">{t.lastUsedAt ? when(t.lastUsedAt) : 'Jamais'}</td>
                <td>
                  <button
                    type="button"
                    className="id-btn id-btn--danger"
                    onClick={() =>
                      ask(`Révoquer « ${t.name} » ?`) &&
                      api
                        .send('DELETE', `/api/scim/tokens/${t.id}`)
                        .then(() => qc.invalidateQueries({ queryKey: ['scim'] }))
                    }
                  >
                    Révoquer
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="id-small id-muted" style={{ margin: 0 }}>
        La valeur d'un jeton ne s'affiche qu'une fois, à sa création. Chaque création et révocation est écrite
        au journal. Adresse SCIM : <code>/scim/v2</code>.
      </p>
      <Dialog open={open} title="Créer un jeton SCIM" onClose={() => setOpen(false)}>
        {value ? (
          <div className="id-stack">
            <Note tone="warn">Copiez la valeur maintenant : elle ne sera plus affichée.</Note>
            <div className="id-secret">{value}</div>
            <div className="id-row">
              <button type="button" className="id-btn" onClick={() => navigator.clipboard?.writeText(value)}>
                Copier
              </button>
              <button type="button" className="id-btn id-btn--primary" onClick={() => setOpen(false)}>
                Fermer
              </button>
            </div>
          </div>
        ) : (
          <form className="id-stack" onSubmit={create}>
            <TextField
              label="Nom"
              value={name}
              onChange={setName}
              hint="Par exemple « Synchronisation Entra »"
              required
              autoFocus
            />
            <TextField
              label="Durée de vie en jours"
              value={days}
              onChange={setDays}
              inputMode="numeric"
              hint="Vide : le jeton n'expire pas"
            />
            <ErrorText error={error} />
            <div className="id-row">
              <button type="submit" className="id-btn id-btn--primary">
                Créer
              </button>
              <button type="button" className="id-btn" onClick={() => setOpen(false)}>
                Annuler
              </button>
            </div>
          </form>
        )}
      </Dialog>
    </section>
  );
}

function EntraSection() {
  const api = useIdApi();
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['entra'], queryFn: () => api.get<Entra>('/api/entra/sync') });
  const cutover = useQuery({
    queryKey: ['cutover'],
    queryFn: async () => {
      try {
        return await api.get<Cutover>('/api/entra/cutover');
      } catch {
        return null;
      }
    },
  });
  const [form, setForm] = useState<{
    tenantId: string;
    clientId: string;
    clientSecret: string;
    intervalMinutes: string;
    coexistenceUntil: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const s = status.data;
  if (!s) return null;
  const f = form ?? {
    tenantId: s.tenantId,
    clientId: s.clientId,
    clientSecret: '',
    intervalMinutes: String(s.intervalMinutes),
    coexistenceUntil: s.coexistenceUntil ?? '',
  };
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    setMessage(null);
    try {
      await fn();
      await qc.invalidateQueries();
    } catch (e) {
      setError(messageOf(e));
    }
  };
  const save = (enabled: boolean) =>
    run(() =>
      api.send('PUT', '/api/entra/sync', {
        enabled,
        tenantId: f.tenantId,
        clientId: f.clientId,
        clientSecret: f.clientSecret || undefined,
        intervalMinutes: Number(f.intervalMinutes),
        coexistenceUntil: f.coexistenceUntil || null,
      }),
    );
  const done = !!s.cutOverAt;
  const connected = !!s.tenantId && s.clientSecretSet;
  return (
    <section className="id-section" aria-labelledby="s-en">
      <div className="id-section__head">
        <h2 className="id-h2" id="s-en">
          Microsoft Entra : cohabitation
        </h2>
        <span className={`id-badge ${done ? '' : s.enabled ? 'id-badge--ok' : 'id-badge--warn'}`}>
          {done ? 'Coupure faite' : s.enabled ? 'Cohabitation en cours' : 'Synchronisation arrêtée'}
        </span>
      </div>
      <ol className="id-steps" aria-label="Étapes de la migration" style={{ flexDirection: 'column' }}>
        <li data-done={connected ? '' : undefined}>
          <span className="id-steps__n">{connected ? '✓' : 1}</span>Connexion à Entra
          {connected ? ` : ${s.tenantId}` : ''}
        </li>
        <li aria-current={s.enabled && !done ? 'step' : undefined} data-done={done ? '' : undefined}>
          <span className="id-steps__n">{done ? '✓' : 2}</span>Synchronisation Entra vers ID, rejouée
          {s.enabled
            ? ` toutes les ${s.intervalMinutes} minutes${s.coexistenceUntil ? ` jusqu'au ${new Date(s.coexistenceUntil).toLocaleDateString('fr-FR')}` : ''}`
            : ''}
          {s.lastRunAt ? `. Dernière : ${when(s.lastRunAt)}.` : ''}
        </li>
        <li data-done={done ? '' : undefined}>
          <span className="id-steps__n">{done ? '✓' : 3}</span>Coupure : arrête la synchronisation, liste les
          comptes non migrés, conserve un rapport
        </li>
      </ol>
      <ErrorText error={error} />
      {message ? <Note tone="ok">{message}</Note> : null}
      {!done ? (
        <form
          className="id-stack"
          onSubmit={(e) => {
            e.preventDefault();
            save(s.enabled);
          }}
        >
          <div className="id-filters">
            <TextField
              label="Locataire (tenant)"
              value={f.tenantId}
              onChange={(v) => setForm({ ...f, tenantId: v })}
              small
            />
            <TextField
              label="Identifiant de l'application"
              value={f.clientId}
              onChange={(v) => setForm({ ...f, clientId: v })}
              small
            />
            <TextField
              label="Secret"
              type="password"
              value={f.clientSecret}
              onChange={(v) => setForm({ ...f, clientSecret: v })}
              small
              hint={s.clientSecretSet ? 'Déjà enregistré : laissez vide pour le garder' : undefined}
            />
            <TextField
              label="Toutes les (minutes)"
              value={f.intervalMinutes}
              onChange={(v) => setForm({ ...f, intervalMinutes: v })}
              inputMode="numeric"
              small
            />
            <TextField
              label="Jusqu'au (AAAA-MM-JJ)"
              value={f.coexistenceUntil}
              onChange={(v) => setForm({ ...f, coexistenceUntil: v })}
              small
            />
          </div>
          <div className="id-actions">
            <button type="submit" className="id-btn">
              Enregistrer
            </button>
            <button type="button" className="id-btn" onClick={() => save(!s.enabled)}>
              {s.enabled ? 'Arrêter la synchronisation' : 'Activer la synchronisation'}
            </button>
            <button
              type="button"
              className="id-btn"
              disabled={!connected}
              onClick={() =>
                run(async () => {
                  const r = await api.send<{ importId: string }>('POST', '/api/entra/sync/run', {
                    dryRun: true,
                  });
                  setMessage(`Aperçu demandé à People (import ${r.importId}).`);
                })
              }
            >
              Aperçu
            </button>
            <button
              type="button"
              className="id-btn"
              disabled={!connected}
              onClick={() =>
                run(async () => {
                  const r = await api.send<{ importId: string }>('POST', '/api/entra/sync/run', {});
                  setMessage(`Synchronisation lancée (import ${r.importId}).`);
                })
              }
            >
              Synchroniser maintenant
            </button>
            <button
              type="button"
              className="id-btn id-btn--danger"
              onClick={() =>
                ask("Couper la synchronisation Entra pour de bon ? C'est irréversible.") &&
                run(() => api.send('POST', '/api/entra/cutover'))
              }
            >
              Couper la synchronisation Entra
            </button>
          </div>
        </form>
      ) : cutover.data ? (
        <div className="id-stack">
          <p style={{ margin: 0 }}>
            Coupure faite le {new Date(cutover.data.cutOverAt).toLocaleDateString('fr-FR')}.{' '}
            {cutover.data.unmigrated.length} compte{cutover.data.unmigrated.length > 1 ? 's' : ''} non migré
            {cutover.data.unmigrated.length > 1 ? 's' : ''}.
          </p>
          <ul className="id-list">
            {cutover.data.unmigrated.map((u) => (
              <li key={u.entraId}>
                <span>
                  {u.name} {u.email ? `(${u.email})` : ''}
                </span>
                <span className="id-muted id-small">{u.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function ClientsSection() {
  const api = useIdApi();
  const qc = useQueryClient();
  const clients = useQuery({ queryKey: ['clients'], queryFn: () => api.get<Client[]>('/api/oidc/clients') });
  const saml = useQuery({ queryKey: ['saml'], queryFn: () => api.get<Saml[]>('/api/saml/clients') });
  const [dialog, setDialog] = useState<null | 'oidc' | 'saml'>(null);
  const [name, setName] = useState('');
  const [uris, setUris] = useState('');
  const [entityId, setEntityId] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      if (dialog === 'oidc') {
        const c = await api.send<{ clientId: string; clientSecret?: string }>('POST', '/api/oidc/clients', {
          name,
          redirectUris: uris.split(/[\s,]+/).filter(Boolean),
        });
        setSecret(`${c.clientId} : ${c.clientSecret ?? ''}`);
      } else {
        await api.send('POST', '/api/saml/clients', { name, entityId, acsUrl: uris.trim() });
        setDialog(null);
      }
      setName('');
      setUris('');
      setEntityId('');
      await qc.invalidateQueries();
    } catch (err) {
      setError(messageOf(err));
    }
  };
  const tunako = (clients.data ?? []).filter((c) => c.kind === 'tunako');
  const third = (clients.data ?? []).filter((c) => c.kind === 'third-party');
  return (
    <section className="id-section" aria-labelledby="s-oi">
      <h2 className="id-h2" id="s-oi">
        Clients OpenID Connect et SAML
      </h2>
      <p className="id-muted" style={{ margin: 0 }}>
        Chaque appli Tunako activée est déjà déclarée, sans secret à saisir. Une appli désactivée perd sa
        configuration.
      </p>
      <ul className="id-chips" aria-label="Applis Tunako préconfigurées">
        {tunako.map((c) => (
          <li key={c.clientId} className="id-badge id-badge--ok" style={{ listStyle: 'none' }}>
            {c.name} · préconfigurée
          </li>
        ))}
      </ul>
      <div className="id-section__head">
        <h3 className="id-h2">Autres applications</h3>
        <span className="id-actions">
          <button
            type="button"
            className="id-btn"
            onClick={() => {
              setSecret(null);
              setDialog('oidc');
            }}
          >
            Ajouter une appli OIDC
          </button>
          <button type="button" className="id-btn" onClick={() => setDialog('saml')}>
            Ajouter une appli SAML
          </button>
        </span>
      </div>
      <div className="id-table-wrap">
        <table className="id-table">
          <caption>Applications tierces</caption>
          <thead>
            <tr>
              <th scope="col">Application</th>
              <th scope="col">Protocole</th>
              <th scope="col">Adresse</th>
              <th scope="col">
                <span className="tk-sr-only">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {third.map((c) => (
              <tr key={c.clientId}>
                <td>
                  <strong>{c.name}</strong>
                </td>
                <td data-label="Protocole">OIDC</td>
                <td data-label="Adresse" className="id-mono">
                  {c.redirectUris[0]}
                </td>
                <td>
                  <button
                    type="button"
                    className="id-btn id-btn--danger"
                    onClick={() =>
                      ask(`Retirer « ${c.name} » ?`) &&
                      api.send('DELETE', `/api/oidc/clients/${c.clientId}`).then(() => qc.invalidateQueries())
                    }
                  >
                    Retirer
                  </button>
                </td>
              </tr>
            ))}
            {(saml.data ?? []).map((c) => (
              <tr key={c.id}>
                <td>
                  <strong>{c.name}</strong>
                </td>
                <td data-label="Protocole">SAML</td>
                <td data-label="Adresse" className="id-mono">
                  {c.acsUrl}
                </td>
                <td>
                  <button
                    type="button"
                    className="id-btn id-btn--danger"
                    onClick={() =>
                      ask(`Retirer « ${c.name} » ?`) &&
                      api.send('DELETE', `/api/saml/clients/${c.id}`).then(() => qc.invalidateQueries())
                    }
                  >
                    Retirer
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="id-small id-muted" style={{ margin: 0 }}>
        Métadonnées SAML du fournisseur d'identité : <a href="/saml/metadata">/saml/metadata</a>. Découverte
        OIDC : <a href="/.well-known/openid-configuration">/.well-known/openid-configuration</a>.
      </p>
      <Dialog
        open={dialog !== null}
        title={dialog === 'oidc' ? 'Ajouter une application OIDC' : 'Ajouter une application SAML'}
        onClose={() => setDialog(null)}
      >
        {secret ? (
          <div className="id-stack">
            <Note tone="warn">Copiez le secret maintenant : il ne sera plus affiché.</Note>
            <div className="id-secret">{secret}</div>
            <button type="button" className="id-btn id-btn--primary" onClick={() => setDialog(null)}>
              Fermer
            </button>
          </div>
        ) : (
          <form className="id-stack" onSubmit={submit}>
            <TextField label="Nom" value={name} onChange={setName} required autoFocus />
            {dialog === 'saml' ? (
              <TextField
                label="Entity ID du fournisseur de service"
                value={entityId}
                onChange={setEntityId}
                required
              />
            ) : null}
            <TextField
              label={dialog === 'saml' ? 'Adresse de retour (ACS)' : 'Adresses de retour (une par ligne)'}
              value={uris}
              onChange={setUris}
              required
            />
            <ErrorText error={error} />
            <div className="id-row">
              <button type="submit" className="id-btn id-btn--primary">
                Enregistrer
              </button>
              <button type="button" className="id-btn" onClick={() => setDialog(null)}>
                Annuler
              </button>
            </div>
          </form>
        )}
      </Dialog>
    </section>
  );
}

function DomainsSection() {
  const api = useIdApi();
  const qc = useQueryClient();
  const domains = useQuery({ queryKey: ['domains'], queryFn: () => api.get<Domain[]>('/api/domains') });
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['domains'] });
    } catch (e) {
      setError(messageOf(e));
    }
  };
  return (
    <section className="id-section" aria-labelledby="s-do">
      <h2 className="id-h2" id="s-do">
        Domaines et alias
      </h2>
      <p className="id-muted" style={{ margin: 0 }}>
        Un domaine se vérifie avec un enregistrement DNS. Les alias d'une personne ne peuvent être que sur un
        domaine vérifié.
      </p>
      <ErrorText error={error} />
      <ul className="id-list">
        {(domains.data ?? []).map((d) => (
          <li key={d.id}>
            <span className="id-list__what">
              <strong>
                {d.name} {d.primary ? <span className="id-badge">Principal</span> : null}
              </strong>
              {d.status === 'pending' ? (
                <span className="id-small id-muted">
                  Créez l'enregistrement TXT <span className="id-mono">{d.verification.name}</span> ={' '}
                  <span className="id-mono">{d.verification.value}</span>
                </span>
              ) : (
                <span className="id-small id-muted">Vérifié</span>
              )}
            </span>
            <span className="id-actions">
              {d.status === 'pending' ? (
                <button
                  type="button"
                  className="id-btn"
                  onClick={() => run(() => api.send('POST', `/api/domains/${d.id}/verify`))}
                >
                  Vérifier
                </button>
              ) : (
                <span className="id-badge id-badge--ok">Vérifié</span>
              )}
              <button
                type="button"
                className="id-btn id-btn--danger"
                onClick={() =>
                  ask(`Retirer ${d.name} ?`) && run(() => api.send('DELETE', `/api/domains/${d.id}`))
                }
              >
                Retirer
              </button>
            </span>
          </li>
        ))}
      </ul>
      <form
        className="id-row"
        onSubmit={(e) => {
          e.preventDefault();
          run(async () => {
            await api.send('POST', '/api/domains', { name });
            setName('');
          });
        }}
        style={{ alignItems: 'flex-end' }}
      >
        <div style={{ minWidth: 260 }}>
          <TextField
            label="Ajouter un domaine"
            value={name}
            onChange={setName}
            small
            hint="Par exemple delcourt-atelier.fr"
          />
        </div>
        <button type="submit" className="id-btn">
          Ajouter
        </button>
      </form>
    </section>
  );
}
