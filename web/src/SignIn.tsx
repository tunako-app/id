import { startAuthentication } from '@simplewebauthn/browser';
import { useQuery } from '@tanstack/react-query';
import { AppMark } from '@tunako/react';
import { type FormEvent, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { messageOf, pub } from './api';
import { ErrorText, TextField } from './ui';

interface Done {
  next: 'welcome' | null;
  redirectTo: string | null;
}

/** The sign-in page: passkey first, then the fallback (password and code), as the mockup draws it. */
export function SignIn() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const uid = params.get('uid') ?? undefined;
  const returnTo = params.get('returnTo') ?? undefined;
  const config = useQuery({
    queryKey: ['auth-config'],
    queryFn: () => pub<{ orgName: string; passwordFallbackEnabled: boolean }>('/api/auth/config'),
  });
  const client = useQuery({
    queryKey: ['interaction', uid],
    queryFn: () => pub<{ clientName: string; app: string | null }>(`/api/auth/interaction/${uid}`),
    enabled: !!uid,
    retry: false,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);

  const finish = (done: Done) => {
    if (done.next === 'welcome')
      navigate(
        `/welcome?${new URLSearchParams({ ...(uid ? { uid } : {}), ...(returnTo ? { returnTo } : {}) })}`,
      );
    else if (done.redirectTo) window.location.assign(done.redirectTo);
  };

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(
        e instanceof Error && e.name === 'NotAllowedError'
          ? 'La passkey a été refusée ou annulée.'
          : messageOf(e),
      );
    } finally {
      setBusy(false);
    }
  };

  const withPasskey = (hybrid: boolean) =>
    run(async () => {
      const o = await pub<{
        challengeId: string;
        options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
      }>('/api/auth/passkey/options', {});
      const optionsJSON = hybrid ? ({ ...o.options, hints: ['hybrid'] } as typeof o.options) : o.options;
      const credential = await startAuthentication({ optionsJSON });
      finish(
        await pub<Done>('/api/auth/passkey/verify', {
          challengeId: o.challengeId,
          credential,
          uid,
          returnTo,
        }),
      );
    });

  const submitPassword = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      const r = await pub<{ challengeId: string }>('/api/auth/password', { email, password });
      setChallenge(r.challengeId);
    });
  };

  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      const body = useRecovery ? { recoveryCode: code } : { code };
      finish(await pub<Done>('/api/auth/second-factor', { challengeId: challenge, ...body, uid, returnTo }));
    });
  };

  const org = config.data?.orgName ?? '';
  return (
    <div className="id-sign">
      <div className="id-sign__brand">
        <div>
          <div className="id-sign__logo">Logo {org}</div>
          <p className="id-sign__org">{org}</p>
          <h2>Bienvenue. Connectez-vous pour retrouver vos applis.</h2>
        </div>
        <div className="id-sign__powered">
          <AppMark app="id" size={24} />
          Compte Tunako ID
        </div>
      </div>
      <main className="id-sign__main">
        <div className="id-sign__card">
          <div>
            {client.data ? <div className="id-sign__for">Pour ouvrir {client.data.clientName}</div> : null}
            <h1 className="id-title">Connexion</h1>
            <p className="id-muted" style={{ margin: '6px 0 0' }}>
              Utilisez la passkey de cet appareil : empreinte, visage ou code de l'appareil, rien d'autre à
              retenir.
            </p>
          </div>
          {client.isError ? (
            <p className="id-error" role="alert">
              Cette demande de connexion a expiré : retournez dans l'appli et recommencez.
            </p>
          ) : null}
          <ErrorText error={error} />
          {challenge ? (
            <form className="id-stack" onSubmit={submitCode} aria-label="Second facteur">
              <TextField
                label={useRecovery ? 'Code de secours' : 'Code à 6 chiffres'}
                value={code}
                onChange={setCode}
                autoComplete="one-time-code"
                inputMode={useRecovery ? 'text' : 'numeric'}
                autoFocus
                required
                hint={
                  useRecovery
                    ? 'Un des dix codes à usage unique reçus à la création de votre compte.'
                    : "Le code de votre application d'authentification."
                }
              />
              <button type="submit" className="id-btn id-btn--primary id-btn--wide" disabled={busy}>
                Se connecter
              </button>
              <button
                type="button"
                className="id-btn id-btn--link"
                onClick={() => {
                  setUseRecovery(!useRecovery);
                  setCode('');
                }}
              >
                {useRecovery ? 'Utiliser un code de mon application' : 'Utiliser un code de secours'}
              </button>
            </form>
          ) : (
            <>
              <div className="id-stack" style={{ gap: 12 }}>
                <button
                  type="button"
                  className="id-btn id-btn--primary id-btn--big"
                  disabled={busy}
                  onClick={() => withPasskey(false)}
                >
                  Se connecter avec ma passkey
                </button>
                <button
                  type="button"
                  className="id-btn id-btn--wide"
                  disabled={busy}
                  onClick={() => withPasskey(true)}
                >
                  Utiliser la passkey d'un autre appareil
                </button>
              </div>
              {config.data?.passwordFallbackEnabled ? (
                <>
                  {/* biome-ignore lint/a11y/useSemanticElements: the separator carries a text, <hr> cannot */}
                  <div className="id-sep" role="separator">
                    ou, à défaut de passkey
                  </div>
                  <form
                    className="id-stack"
                    onSubmit={submitPassword}
                    aria-label="Connexion par mot de passe"
                  >
                    <TextField
                      label="Adresse professionnelle"
                      type="email"
                      value={email}
                      onChange={setEmail}
                      autoComplete="username"
                      required
                    />
                    <TextField
                      label="Mot de passe"
                      type="password"
                      value={password}
                      onChange={setPassword}
                      autoComplete="current-password"
                      required
                    />
                    <button type="submit" className="id-btn id-btn--wide" disabled={busy}>
                      Continuer avec un mot de passe et un code
                    </button>
                    <p className="id-small id-muted" style={{ margin: 0 }}>
                      Un code à usage unique de votre application d'authentification vous sera demandé
                      ensuite.
                    </p>
                  </form>
                </>
              ) : null}
            </>
          )}
          <div className="id-sign__foot">
            <span>
              Accès perdu ? Contactez votre administrateur : il peut vous envoyer un lien pour créer une
              nouvelle passkey.
            </span>
            <span>Français</span>
          </div>
        </div>
      </main>
    </div>
  );
}
