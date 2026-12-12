import { startRegistration } from '@simplewebauthn/browser';
import { AppMark } from '@tunako/react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { messageOf, pub } from './api';
import { thisDevice } from './format';
import { ErrorText, Note } from './ui';

type Opts = Parameters<typeof startRegistration>[0]['optionsJSON'];
interface Session {
  signedIn: boolean;
  name?: string;
  passkeyCount?: number;
  canSkip?: boolean;
}

/** The first-passkey assistant: create a passkey, add a second device, keep the recovery codes. */
export function Welcome() {
  const [params] = useSearchParams();
  const token = params.get('token');
  const uid = params.get('uid') ?? undefined;
  const returnTo = params.get('returnTo') ?? undefined;
  const [session, setSession] = useState<Session | null>(null);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [created, setCreated] = useState<string[]>([]);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        // An invitation or re-enrolment link: spent here, it lets the person in to create their passkey.
        if (token) await pub('/api/auth/redeem', { token, uid, returnTo });
        const s = await pub<Session>('/api/auth/session');
        if (!s.signedIn)
          window.location.assign(
            `/sign-in?${new URLSearchParams({ ...(uid ? { uid } : {}), ...(returnTo ? { returnTo } : {}) })}`,
          );
        setSession(s);
      } catch (e) {
        setError(messageOf(e));
      }
    })();
  }, [token, uid, returnTo]);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(
        e instanceof Error && e.name === 'NotAllowedError'
          ? "L'appareil a refusé ou annulé la création."
          : messageOf(e),
      );
    } finally {
      setBusy(false);
    }
  };

  const first = session?.name?.split(' ')[0] ?? '';
  const create = (hint?: 'hybrid' | 'security-key') =>
    run(async () => {
      const o = await pub<{ registrationId: string; options: Opts }>('/api/auth/enrol/options', {});
      const optionsJSON = hint ? ({ ...o.options, hints: [hint] } as Opts) : o.options;
      const credential = await startRegistration({ optionsJSON });
      const name =
        hint === 'security-key'
          ? `Clé de sécurité de ${first}`
          : hint === 'hybrid'
            ? `Téléphone de ${first}`
            : `${thisDevice()} de ${first}`;
      const p = await pub<{ name: string }>('/api/auth/enrol/verify', {
        registrationId: o.registrationId,
        credential,
        name,
      });
      setCreated((c) => [...c, p.name]);
      setStep(2);
    });

  const makeCodes = () =>
    run(async () => setCodes((await pub<{ codes: string[] }>('/api/auth/enrol/recovery-codes', {})).codes));
  const carryOn = () =>
    run(async () => {
      const { redirectTo } = await pub<{ redirectTo: string }>('/api/auth/continue', { uid, returnTo });
      window.location.assign(redirectTo);
    });
  const skip = () =>
    run(async () => {
      await pub('/api/auth/enrol/skip', {});
      await carryOn();
    });

  const steps = ['Créer une passkey', 'Ajouter un second appareil', 'Codes de secours'];
  return (
    <div className="id-wizard">
      <header className="id-wizard__head">
        <AppMark app="id" size={28} />
        <strong>Tunako</strong>
        <span className="id-muted">{session?.name ?? ''}</span>
      </header>
      <main className="id-wizard__main">
        <ol className="id-steps" aria-label="Étapes">
          {steps.map((s, i) => (
            <li
              key={s}
              aria-current={step === i + 1 ? 'step' : undefined}
              data-done={step > i + 1 ? '' : undefined}
            >
              <span className="id-steps__n">{step > i + 1 ? '✓' : i + 1}</span>
              {s}
              <span className="tk-sr-only">
                {step > i + 1 ? ' (terminée)' : step === i + 1 ? ' (étape en cours)' : ''}
              </span>
            </li>
          ))}
        </ol>
        <ErrorText error={error} />
        {step === 1 ? (
          <div className="id-stack">
            <p className="id-muted" style={{ margin: 0 }}>
              Bienvenue{first ? `, ${first}` : ''}. C'est votre première connexion.
            </p>
            <h1 className="id-title">Créez votre passkey</h1>
            <p style={{ margin: 0 }}>
              Une passkey remplace le mot de passe : vous vous connectez avec l'empreinte, le visage ou le
              code de cet appareil. Elle ne quitte jamais l'appareil et ne peut pas être devinée ni
              hameçonnée.
            </p>
            <div className="id-panel">
              <span>Cet appareil : {thisDevice()}</span>
              <span className="id-small id-muted">
                Nom proposé : « {thisDevice()} de {first} »
              </span>
              <button
                type="button"
                className="id-btn id-btn--primary id-btn--big"
                disabled={busy || !session}
                onClick={() => create()}
              >
                Créer ma passkey
              </button>
              {session?.canSkip ? (
                <button type="button" className="id-btn" disabled={busy} onClick={skip}>
                  Mon appareil ne le permet pas
                </button>
              ) : null}
            </div>
            <p className="id-small id-muted" style={{ margin: 0 }}>
              Pour les profils sans passkey possible, le repli par mot de passe et application
              d'authentification reste disponible. Cette étape est demandée avant d'ouvrir les applis.
            </p>
          </div>
        ) : (
          <div className="id-stack">
            <Note tone="ok">Passkey créée : « {created[0]} ». Vous pouvez déjà ouvrir vos applis.</Note>
            {step === 2 ? (
              <div className="id-panel">
                <h2 className="id-h2">Ajoutez votre téléphone</h2>
                <p style={{ margin: 0 }}>
                  Deux passkeys sont recommandées : si vous perdez ou changez de poste, l'autre vous garde
                  l'accès. Votre navigateur affichera un code à scanner avec le téléphone.
                </p>
                {created.length > 1 ? (
                  <Note tone="ok">Ajoutée : « {created[created.length - 1]} ».</Note>
                ) : null}
                <div className="id-row">
                  <button type="button" className="id-btn" disabled={busy} onClick={() => create('hybrid')}>
                    Ajouter avec ce téléphone
                  </button>
                  <button
                    type="button"
                    className="id-btn"
                    disabled={busy}
                    onClick={() => create('security-key')}
                  >
                    Utiliser une clé de sécurité
                  </button>
                </div>
                <button
                  type="button"
                  className="id-btn id-btn--link"
                  onClick={() => {
                    setStep(3);
                    makeCodes();
                  }}
                >
                  Continuer vers les codes de secours
                </button>
              </div>
            ) : (
              <div className="id-panel">
                <h2 className="id-h2">Gardez vos codes de secours</h2>
                <p style={{ margin: 0 }}>
                  Dix codes à usage unique. Ils ne s'affichent qu'une fois : rangez-les dans Vault ou
                  imprimez-les.
                </p>
                {codes ? (
                  <ul className="id-codes" aria-label="Codes de secours">
                    {codes.map((c) => (
                      <li key={c}>{c}</li>
                    ))}
                  </ul>
                ) : null}
                <div className="id-row">
                  <button
                    type="button"
                    className="id-btn"
                    disabled={!codes}
                    onClick={() => navigator.clipboard?.writeText((codes ?? []).join('\n'))}
                  >
                    Copier
                  </button>
                  <a
                    className="id-btn"
                    aria-disabled={!codes}
                    href={`data:text/plain;charset=utf-8,${encodeURIComponent((codes ?? []).join('\n'))}`}
                    download="codes-de-secours-tunako.txt"
                  >
                    Télécharger
                  </a>
                </div>
                <div className="id-row id-row--between">
                  <button type="button" className="id-btn" disabled={busy} onClick={carryOn}>
                    Plus tard
                  </button>
                  <button
                    type="button"
                    className="id-btn id-btn--primary"
                    disabled={busy || !codes}
                    onClick={carryOn}
                  >
                    J'ai rangé mes codes, ouvrir mes applis
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

/** The "this was not me" link of a security mail. */
export function NotMe() {
  const [params] = useSearchParams();
  const [state, setState] = useState<'ask' | 'done' | 'bad'>('ask');
  return (
    <div className="id-wizard">
      <main className="id-wizard__main">
        <h1 className="id-title">Ce n'est pas moi</h1>
        {state === 'done' ? (
          <Note tone="ok">
            Votre compte est suspendu et les administrateurs sont prévenus. Ils vous contacteront pour le
            rétablir.
          </Note>
        ) : (
          <>
            <p>
              Vous n'avez pas fait cette modification de vos moyens de connexion ? Suspendez votre compte : un
              administrateur vérifiera avec vous.
            </p>
            {state === 'bad' ? (
              <p className="id-error" role="alert">
                Ce lien n'est plus valable.
              </p>
            ) : null}
            <button
              type="button"
              className="id-btn id-btn--danger"
              onClick={() =>
                pub('/api/auth/not-me', { token: params.get('token') })
                  .then(() => setState('done'))
                  .catch(() => setState('bad'))
              }
            >
              Suspendre mon compte
            </button>
          </>
        )}
      </main>
    </div>
  );
}
