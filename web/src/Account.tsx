import { startRegistration } from '@simplewebauthn/browser';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useConfig } from '@tunako/react';
import { type FormEvent, useState } from 'react';
import { type Me, messageOf, type Session, useIdApi } from './api';
import { when } from './format';
import { useMe } from './Shell';
import { ask, Dialog, ErrorText, Note, SelectField, TextField } from './ui';

interface Passkey {
  id: string;
  name: string;
  kind: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Runs a call and keeps its error for the page to show. */
function useAction() {
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(
        e instanceof Error && e.name === 'NotAllowedError' ? "L'appareil a refusé ou annulé." : messageOf(e),
      );
      return false;
    }
  };
  return { error, run, setError };
}

export function Profile() {
  const me = useMe();
  const api = useIdApi();
  const qc = useQueryClient();
  const [name, setName] = useState<string | null>(null);
  const { error, run } = useAction();
  if (!me.data) return null;
  const u = me.data;
  const save = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api.send('PATCH', `/api/users/${u.id}`, { name });
      await qc.invalidateQueries({ queryKey: ['me'] });
      setName(null);
    });
  };
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Mon compte</p>
          <h1 className="id-title">Profil</h1>
        </div>
      </div>
      <section className="id-section" aria-labelledby="p-id">
        <h2 className="id-h2" id="p-id">
          Identité
        </h2>
        <ul className="id-list">
          <li>
            <span className="id-muted">Adresse principale</span>
            <span>{u.email}</span>
          </li>
          {u.aliases.length > 0 ? (
            <li>
              <span className="id-muted">Alias</span>
              <span>{u.aliases.join(', ')}</span>
            </li>
          ) : null}
          <li>
            <span className="id-muted">Compte</span>
            <span>
              {u.kind === 'person'
                ? 'Personne (fiche People)'
                : u.kind === 'guest'
                  ? 'Invité'
                  : u.kind === 'admin'
                    ? 'Administrateur de secours'
                    : 'Service'}
            </span>
          </li>
          <li>
            <span className="id-muted">Rôle</span>
            <span>{u.role === 'admin' ? 'Administrateur' : 'Membre'}</span>
          </li>
          <li>
            <span className="id-muted">Dernière connexion</span>
            <span>{when(u.lastSignInAt)}</span>
          </li>
        </ul>
        <form className="id-row" onSubmit={save} style={{ alignItems: 'flex-end' }}>
          <div style={{ minWidth: 260 }}>
            <TextField label="Nom affiché" value={name ?? u.name} onChange={setName} small />
          </div>
          <button type="submit" className="id-btn" disabled={name === null || name === u.name}>
            Enregistrer
          </button>
        </form>
        <p className="id-small id-muted" style={{ margin: 0 }}>
          Le nom et l'adresse d'une personne viennent de sa fiche People.
        </p>
        <ErrorText error={error} />
      </section>
    </>
  );
}

export function Devices() {
  const config = useConfig();
  const sessions = useSessions();
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Mon compte</p>
          <h1 className="id-title">Appareils</h1>
        </div>
      </div>
      {config.enabled.includes('devices') ? (
        <Note>La liste des postes avec leur état de conformité vient de Devices.</Note>
      ) : (
        <Note>
          Sans Devices, la liste des postes n'existe pas. Vos connexions en cours sont dans « Sécurité ».
        </Note>
      )}
      <SessionsTable sessions={sessions.data ?? []} />
    </>
  );
}

export function Locale() {
  const me = useMe();
  const api = useIdApi();
  const qc = useQueryClient();
  const [locale, setLocale] = useState<string | null>(null);
  const [tz, setTz] = useState<string | null>(null);
  const { error, run } = useAction();
  if (!me.data) return null;
  const save = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api.send('PATCH', `/api/users/${me.data?.id}`, {
        locale: locale ?? me.data?.locale,
        timezone: tz ?? me.data?.timezone,
      });
      await qc.invalidateQueries({ queryKey: ['me'] });
    });
  };
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Mon compte</p>
          <h1 className="id-title">Langue et fuseau</h1>
        </div>
      </div>
      <form className="id-section" onSubmit={save} style={{ maxWidth: 480 }}>
        <SelectField
          label="Langue"
          value={locale ?? me.data.locale}
          onChange={setLocale}
          options={[
            ['fr', 'Français'],
            ['en', 'English'],
          ]}
        />
        <TextField
          label="Fuseau horaire"
          value={tz ?? me.data.timezone}
          onChange={setTz}
          hint="Par exemple Europe/Paris"
          small
        />
        <ErrorText error={error} />
        <div>
          <button type="submit" className="id-btn id-btn--primary">
            Enregistrer
          </button>
        </div>
      </form>
    </>
  );
}

function useSessions() {
  const api = useIdApi();
  return useQuery({ queryKey: ['my-sessions'], queryFn: () => api.get<Session[]>('/api/me/sessions') });
}

function SessionsTable({ sessions, onRevoke }: { sessions: Session[]; onRevoke?: (id: string) => void }) {
  return (
    <div className="id-table-wrap">
      <table className="id-table">
        <caption>Sessions actives</caption>
        <thead>
          <tr>
            <th scope="col">Appareil</th>
            <th scope="col">Lieu</th>
            <th scope="col">Dernière activité</th>
            <th scope="col">
              <span className="tk-sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((s) => (
            <tr key={s.id}>
              <td data-label="Appareil">
                <strong>{s.device ?? 'Appareil inconnu'}</strong>
              </td>
              <td data-label="Lieu">{s.country ?? 'Inconnu'}</td>
              <td data-label="Dernière activité">{when(s.lastSeenAt)}</td>
              <td>
                {s.current ? (
                  <span className="id-badge id-badge--ok">Cette session</span>
                ) : onRevoke ? (
                  <button type="button" className="id-btn id-btn--danger" onClick={() => onRevoke(s.id)}>
                    Révoquer
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Security() {
  const api = useIdApi();
  const qc = useQueryClient();
  const me = useMe();
  const passkeys = useQuery({
    queryKey: ['passkeys'],
    queryFn: () => api.get<Passkey[]>('/api/me/passkeys'),
  });
  const codes = useQuery({
    queryKey: ['codes'],
    queryFn: () => api.get<{ remaining: number }>('/api/me/recovery-codes'),
  });
  const sessions = useSessions();
  const { error, run } = useAction();
  const [dialog, setDialog] = useState<null | 'password' | 'totp' | 'codes'>(null);
  const [fresh, setFresh] = useState<string[] | null>(null);
  const refresh = () => qc.invalidateQueries();
  const rename = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      api.send('PATCH', `/api/me/passkeys/${id}`, { name }),
    onSuccess: refresh,
  });

  const addPasskey = () =>
    run(async () => {
      const b = await api.send<{
        registrationId: string;
        options: Parameters<typeof startRegistration>[0]['optionsJSON'];
      }>('POST', '/api/me/passkeys/registration');
      const credential = await startRegistration({ optionsJSON: b.options });
      await api.send('POST', '/api/me/passkeys', {
        registrationId: b.registrationId,
        credential,
        name: `Passkey ${(passkeys.data?.length ?? 0) + 1}`,
      });
      await refresh();
    });
  const u: Me | undefined = me.data;
  const count = passkeys.data?.length ?? 0;
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Mon compte</p>
          <h1 className="id-title">Sécurité</h1>
          <p className="id-muted" style={{ margin: '6px 0 0' }}>
            Chaque ajout ou retrait de passkey vous envoie un mail de sécurité avec un lien « Ce n'est pas moi
            ».
          </p>
        </div>
      </div>
      <ErrorText error={error} />

      <section className="id-section" aria-labelledby="c-pk">
        <div className="id-section__head">
          <div className="id-row">
            <h2 className="id-h2" id="c-pk">
              Passkeys
            </h2>
            <span className={`id-badge ${count >= 2 ? 'id-badge--ok' : 'id-badge--warn'}`}>
              {count} passkey{count > 1 ? 's' : ''}
              {count >= 2 ? ' : recommandé' : ' : ajoutez-en une seconde'}
            </span>
          </div>
          <button type="button" className="id-btn" onClick={addPasskey}>
            Ajouter une passkey
          </button>
        </div>
        <ul className="id-list">
          {(passkeys.data ?? []).map((p) => (
            <li key={p.id}>
              <span className="id-list__what">
                <strong>{p.name}</strong>
                <span className="id-small id-muted">
                  Ajoutée le {new Date(p.createdAt).toLocaleDateString('fr-FR')} · dernier usage{' '}
                  {p.lastUsedAt ? when(p.lastUsedAt) : 'jamais'}
                </span>
              </span>
              <span className="id-actions">
                <button
                  type="button"
                  className="id-btn"
                  onClick={() => {
                    const n = window.prompt('Nouveau nom', p.name);
                    if (n) rename.mutate({ id: p.id, name: n });
                  }}
                >
                  Renommer
                </button>
                <button
                  type="button"
                  className="id-btn id-btn--danger"
                  onClick={() =>
                    ask(`Retirer « ${p.name} » ?`) &&
                    run(async () => {
                      await api.send('DELETE', `/api/me/passkeys/${p.id}`);
                      await refresh();
                    })
                  }
                >
                  Retirer
                </button>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="id-section" aria-labelledby="c-oth">
        <h2 className="id-h2" id="c-oth">
          Autres moyens de connexion
        </h2>
        <ul className="id-list">
          <li>
            <span className="id-list__what">
              <strong>Mot de passe</strong>
              <span className="id-small id-muted">
                {u?.passwordFallbackAvailable
                  ? 'Repli actif : utilisable avec un code à usage unique'
                  : 'Repli coupé pour vous par votre administrateur'}
              </span>
            </span>
            <button
              type="button"
              className="id-btn"
              disabled={!u?.passwordFallbackAvailable}
              onClick={() => setDialog('password')}
            >
              Changer le mot de passe
            </button>
          </li>
          <li>
            <span className="id-list__what">
              <strong>Application d'authentification (TOTP)</strong>
              <span className="id-small id-muted">
                {u?.totpEnabled ? 'Activée · code à 6 chiffres' : 'Non configurée'}
              </span>
            </span>
            <span className="id-actions">
              {u?.totpEnabled ? (
                <button
                  type="button"
                  className="id-btn id-btn--danger"
                  onClick={() =>
                    ask('Retirer le TOTP retire aussi le repli par mot de passe. Continuer ?') &&
                    run(async () => {
                      await api.send('DELETE', '/api/me/totp');
                      await refresh();
                    })
                  }
                >
                  Retirer
                </button>
              ) : null}
              <button
                type="button"
                className="id-btn"
                disabled={!u?.passwordFallbackAvailable}
                onClick={() => setDialog('totp')}
              >
                {u?.totpEnabled ? 'Reconfigurer' : 'Configurer'}
              </button>
            </span>
          </li>
          <li>
            <span className="id-list__what">
              <strong>Codes de secours</strong>
              <span className="id-small id-muted">
                {codes.data?.remaining ?? 0} codes sur 10 restants · à usage unique
              </span>
            </span>
            <button
              type="button"
              className="id-btn"
              onClick={() =>
                run(async () => {
                  setFresh((await api.send<{ codes: string[] }>('POST', '/api/me/recovery-codes')).codes);
                  setDialog('codes');
                  await refresh();
                })
              }
            >
              Générer de nouveaux codes
            </button>
          </li>
        </ul>
      </section>

      <section className="id-section" aria-labelledby="c-ss">
        <div className="id-section__head">
          <h2 className="id-h2" id="c-ss">
            Sessions actives
          </h2>
          <button
            type="button"
            className="id-btn"
            onClick={() =>
              run(async () => {
                await api.send('POST', '/api/me/sessions/revoke-others');
                await refresh();
              })
            }
          >
            Révoquer toutes les autres sessions
          </button>
        </div>
        <SessionsTable
          sessions={sessions.data ?? []}
          onRevoke={(id) =>
            run(async () => {
              await api.send('DELETE', `/api/me/sessions/${id}`);
              await refresh();
            })
          }
        />
      </section>

      <PasswordDialog
        open={dialog === 'password'}
        onClose={() => setDialog(null)}
        hasPassword={true}
        onDone={refresh}
      />
      <TotpDialog open={dialog === 'totp'} onClose={() => setDialog(null)} onDone={refresh} />
      <Dialog
        open={dialog === 'codes'}
        title="Vos nouveaux codes de secours"
        onClose={() => {
          setDialog(null);
          setFresh(null);
        }}
      >
        <p style={{ margin: 0 }}>
          Dix codes à usage unique. Ils ne s'affichent qu'une fois : rangez-les dans Vault ou imprimez-les.
        </p>
        <ul className="id-codes">
          {(fresh ?? []).map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <div className="id-row">
          <button
            type="button"
            className="id-btn"
            onClick={() => navigator.clipboard?.writeText((fresh ?? []).join('\n'))}
          >
            Copier
          </button>
          <button type="button" className="id-btn id-btn--primary" onClick={() => setDialog(null)}>
            J'ai rangé mes codes
          </button>
        </div>
      </Dialog>
    </>
  );
}

function PasswordDialog({
  open,
  onClose,
  hasPassword,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  hasPassword: boolean;
  onDone: () => void;
}) {
  const api = useIdApi();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const { error, run } = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api.send('PUT', '/api/me/password', { currentPassword: current || undefined, newPassword: next });
      setCurrent('');
      setNext('');
      onDone();
      onClose();
    });
  };
  return (
    <Dialog open={open} title="Mot de passe de repli" onClose={onClose}>
      <form className="id-stack" onSubmit={submit}>
        {hasPassword ? (
          <TextField
            label="Mot de passe actuel"
            type="password"
            value={current}
            onChange={setCurrent}
            autoComplete="current-password"
          />
        ) : null}
        <TextField
          label="Nouveau mot de passe"
          type="password"
          value={next}
          onChange={setNext}
          autoComplete="new-password"
          hint="12 caractères au moins. Il ne sert qu'avec un code de votre application d'authentification."
          required
          autoFocus
        />
        <ErrorText error={error} />
        <div className="id-row">
          <button type="submit" className="id-btn id-btn--primary">
            Enregistrer
          </button>
          <button type="button" className="id-btn" onClick={onClose}>
            Annuler
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function TotpDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const api = useIdApi();
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState('');
  const { error, run } = useAction();
  const start = () => run(async () => setSetup(await api.send('POST', '/api/me/totp')));
  const confirm = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api.send('POST', '/api/me/totp/confirm', { code });
      setSetup(null);
      setCode('');
      onDone();
      onClose();
    });
  };
  return (
    <Dialog
      open={open}
      title="Application d'authentification"
      onClose={() => {
        setSetup(null);
        onClose();
      }}
    >
      {setup ? (
        <form className="id-stack" onSubmit={confirm}>
          <p style={{ margin: 0 }}>
            Ajoutez ce compte dans votre application d'authentification avec la clé ci-dessous (ou le lien
            otpauth), puis saisissez le premier code.
          </p>
          <div className="id-secret" role="note" aria-label="Clé secrète">
            {setup.secret}
          </div>
          <a href={setup.otpauthUrl} className="id-small">
            Ouvrir dans l'application
          </a>
          <TextField
            label="Code à 6 chiffres"
            value={code}
            onChange={setCode}
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            autoFocus
          />
          <ErrorText error={error} />
          <div className="id-row">
            <button type="submit" className="id-btn id-btn--primary">
              Activer
            </button>
          </div>
        </form>
      ) : (
        <div className="id-stack">
          <p style={{ margin: 0 }}>
            Rien n'est actif tant que vous n'avez pas confirmé avec un premier code.
          </p>
          <ErrorText error={error} />
          <div className="id-row">
            <button type="button" className="id-btn id-btn--primary" onClick={start}>
              Commencer
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
