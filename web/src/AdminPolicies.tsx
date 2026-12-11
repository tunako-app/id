import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTeams, useUsers } from './AdminUsers';
import { messageOf, useIdApi } from './api';
import { ErrorText, Note, SelectField, Switch, TextField } from './ui';

interface Policy {
  sessionHours: number;
  passwordFallbackEnabled: boolean;
  passwordFallbackDisabledTeamIds: string[];
  secondFactorRequired: boolean;
  allowedCountries: string[];
  maxFailedSignIns: number;
  lockMinutes: number;
  disabledAccountDeletionDays: number;
  alertRecipientIds?: string[];
}

const HOURS: Array<[string, string]> = [
  ['1', '1 heure'],
  ['8', '8 heures'],
  ['12', '12 heures'],
  ['24', '24 heures'],
  ['72', '3 jours'],
  ['168', '7 jours'],
  ['720', '30 jours'],
];

export function Policies() {
  const api = useIdApi();
  const qc = useQueryClient();
  const saved = useQuery({ queryKey: ['policy'], queryFn: () => api.get<Policy>('/api/policy') });
  const teams = useTeams();
  const users = useUsers();
  const [draft, setDraft] = useState<Policy | null>(null);
  const [country, setCountry] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const p = draft ?? saved.data;
  if (!p || !saved.data) return null;
  const set = (patch: Partial<Policy>) => {
    setDraft({ ...p, ...patch });
    setDone(false);
  };
  const offFor = new Set(p.passwordFallbackDisabledTeamIds);
  const noSecond = (users.data ?? []).filter((u) => u.status === 'active' && u.kind !== 'service');
  const offPeople = noSecond.filter((u) => u.teamIds.some((t) => offFor.has(t)));
  const longer = saved.data.sessionHours > p.sessionHours;
  const save = async () => {
    setError(null);
    try {
      setDraft(await api.send<Policy>('PUT', '/api/policy', p));
      setDraft(null);
      setDone(true);
      await qc.invalidateQueries({ queryKey: ['policy'] });
    } catch (e) {
      setError(messageOf(e));
    }
  };
  const hoursOptions = HOURS.some(([v]) => Number(v) === p.sessionHours)
    ? HOURS
    : [...HOURS, [String(p.sessionHours), `${p.sessionHours} heures`] as [string, string]];
  return (
    <>
      <div className="id-head">
        <div>
          <p className="id-eyebrow">Administration d'ID</p>
          <h1 className="id-title">Politiques</h1>
        </div>
      </div>
      <div className="id-split">
        <div className="id-stack" style={{ gap: 24 }}>
          <section className="id-section" aria-labelledby="p-au">
            <h2 className="id-h2" id="p-au">
              Authentification
            </h2>
            <Switch
              checked
              title="Passkey d'abord"
              hint="Toujours proposée en premier, sur toutes les pages de connexion."
              onChange={() => undefined}
            />
            <Switch
              checked={p.passwordFallbackEnabled}
              title="Repli par mot de passe et code à usage unique"
              hint="Actif par défaut, pour les profils sans passkey possible."
              onChange={(v) => set({ passwordFallbackEnabled: v })}
            />
            {p.passwordFallbackEnabled ? (
              <div className="id-stack">
                <span className="id-small id-muted">Repli coupé pour ces groupes (passkey obligatoire)</span>
                <div className="id-chips">
                  {(teams.data ?? []).map((t) => (
                    <label key={t.id} className="id-chip" style={{ paddingRight: 10 }}>
                      <input
                        type="checkbox"
                        checked={offFor.has(t.id)}
                        onChange={(e) =>
                          set({
                            passwordFallbackDisabledTeamIds: e.target.checked
                              ? [...offFor, t.id]
                              : [...offFor].filter((x) => x !== t.id),
                          })
                        }
                      />
                      {t.name}
                    </label>
                  ))}
                </div>
              </div>
            ) : null}
            <Switch
              checked={p.secondFactorRequired}
              title="Second facteur obligatoire pour tous"
              hint="Une personne sans passkey ne peut plus passer l'assistant de première connexion."
              onChange={(v) => set({ secondFactorRequired: v })}
            />
          </section>
          <section className="id-section" aria-labelledby="p-se">
            <h2 className="id-h2" id="p-se">
              Sessions
            </h2>
            <SelectField
              label="Durée maximale d'une session"
              value={String(p.sessionHours)}
              onChange={(v) => set({ sessionHours: Number(v) })}
              options={hoursOptions}
            />
            <p className="id-small id-muted" style={{ margin: 0 }}>
              Une appli peut exiger une nouvelle passkey juste avant un acte sensible : signature, facture
              au-dessus d'un seuil, changement d'IBAN.
            </p>
          </section>
          <section className="id-section" aria-labelledby="p-ge">
            <h2 className="id-h2" id="p-ge">
              Pays et protection
            </h2>
            {/* biome-ignore lint/a11y/useSemanticElements: a group of removable chips, not a form fieldset */}
            <div className="id-chips" role="group" aria-label="Pays autorisés">
              {p.allowedCountries.length === 0 ? <span className="id-muted">Tous les pays</span> : null}
              {p.allowedCountries.map((c) => (
                <span key={c} className="id-chip">
                  {c}
                  <button
                    type="button"
                    aria-label={`Retirer ${c}`}
                    onClick={() => set({ allowedCountries: p.allowedCountries.filter((x) => x !== c) })}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
            <form
              className="id-row"
              style={{ alignItems: 'flex-end' }}
              onSubmit={(e) => {
                e.preventDefault();
                const c = country.trim().toUpperCase();
                if (/^[A-Z]{2}$/.test(c) && !p.allowedCountries.includes(c))
                  set({ allowedCountries: [...p.allowedCountries, c] });
                setCountry('');
              }}
            >
              <div style={{ width: 200 }}>
                <TextField
                  label="Ajouter un pays"
                  value={country}
                  onChange={setCountry}
                  small
                  hint="Code à deux lettres : FR, BE, CH"
                />
              </div>
              <button type="submit" className="id-btn">
                Ajouter un pays
              </button>
            </form>
            <div className="id-filters">
              <TextField
                label="Échecs avant verrouillage"
                value={String(p.maxFailedSignIns)}
                onChange={(v) => set({ maxFailedSignIns: Number(v) || 1 })}
                inputMode="numeric"
                small
              />
              <TextField
                label="Durée du verrouillage (minutes)"
                value={String(p.lockMinutes)}
                onChange={(v) => set({ lockMinutes: Number(v) || 1 })}
                inputMode="numeric"
                small
              />
              <TextField
                label="Jours avant suppression d'un compte désactivé"
                value={String(p.disabledAccountDeletionDays)}
                onChange={(v) => set({ disabledAccountDeletionDays: Number(v) || 1 })}
                inputMode="numeric"
                small
              />
            </div>
            <p className="id-small id-muted" style={{ margin: 0 }}>
              Verrouillage temporaire après <strong>{p.maxFailedSignIns} échecs</strong>, déblocage par
              l'administrateur (« Réactiver » sur la fiche). Une connexion depuis un pays inhabituel alerte
              l'administrateur dans Home avec le bouton « Suspendre le compte ». Le pays vient de l'en-tête
              que pose votre reverse proxy.
            </p>
          </section>
          <section className="id-section" aria-labelledby="p-co">
            <div className="id-row">
              <h2 className="id-h2" id="p-co">
                Accès conditionnel
              </h2>
              <span className="id-badge id-badge--info">V2</span>
            </div>
            <p className="id-muted" style={{ margin: 0 }}>
              Plages IP, appareil enrôlé ou conforme exigé, applis sensibles. Disponible avec Devices.
            </p>
          </section>
        </div>
        <aside className="id-section" aria-label="Effet des réglages">
          <h2 className="id-h2">Ce que ça change</h2>
          <ul className="id-list">
            <li>
              {offPeople.length > 0
                ? `${offPeople.length} personne${offPeople.length > 1 ? 's' : ''} devront se connecter par passkey.`
                : "Personne n'est obligé d'utiliser une passkey."}
            </li>
            {longer ? (
              <li>
                Les sessions plus longues que {p.sessionHours} heures se ferment à la prochaine requête.
              </li>
            ) : null}
            <li>
              {p.allowedCountries.length
                ? `Connexion possible depuis : ${p.allowedCountries.join(', ')}.`
                : 'Connexion possible depuis tous les pays.'}
            </li>
          </ul>
          <ErrorText error={error} />
          {done ? <Note tone="ok">Politiques enregistrées.</Note> : null}
          <button type="button" className="id-btn id-btn--primary" onClick={save} disabled={!draft}>
            Enregistrer les politiques
          </button>
          <p className="id-small id-muted" style={{ margin: 0 }}>
            Chaque changement de politique est écrit au journal d'audit.
          </p>
        </aside>
      </div>
    </>
  );
}
