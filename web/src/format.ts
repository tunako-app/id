const rtf = new Intl.RelativeTimeFormat('fr', { numeric: 'auto' });

/** "il y a 3 jours", "aujourd'hui à 08:52": what the lists show instead of a timestamp. */
export function when(iso: string | null | undefined): string {
  if (!iso) return 'Jamais';
  const d = new Date(iso);
  const diff = (d.getTime() - Date.now()) / 1000;
  const abs = Math.abs(diff);
  if (abs < 90) return 'maintenant';
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  if (abs < 7 * 86400) return rtf.format(Math.round(diff / 86400), 'day');
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
}

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString('fr-FR', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();

/** "Chrome sur macOS" from the user agent, for a name proposed to a new passkey. */
export function thisDevice(): string {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iPhone'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac/.test(ua)
          ? 'Mac'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'appareil';
  return os;
}

export const STATUS: Record<string, string> = { planned: 'Planifié', active: 'Actif', disabled: 'Désactivé' };
export const REASON: Record<string, string> = {
  suspended: 'Suspendu',
  compromised: 'Compromis',
  departed: 'Parti',
  expired: 'Expiré',
  admin: 'Désactivé',
};

/** The French name of an audit event type. */
export const EVENT: Record<string, string> = {
  'sign-in': 'Connexion',
  'sign-in-failed': 'Échec de connexion',
  'sign-in-blocked': 'Connexion refusée (pays)',
  'sign-in-locked': 'Verrouillage après échecs',
  'sign-out': 'Déconnexion',
  'sso-saml': 'Connexion SAML',
  'passkey-added': "Ajout d'une passkey",
  'passkey-removed': "Retrait d'une passkey",
  'passkeys-reset': 'Réinitialisation des passkeys',
  'password-changed': 'Changement de mot de passe',
  'totp-changed': 'Changement de TOTP',
  'recovery-codes-regenerated': 'Nouveaux codes de secours',
  'recovery-code-used': 'Code de secours utilisé',
  'step-up': 'Authentification renforcée',
  'session-revoked': 'Session révoquée',
  'user-created': 'Compte créé depuis People',
  'user-created-manually': 'Compte créé à la main',
  'user-updated': 'Compte modifié',
  'user-disabled': 'Compte désactivé',
  'user-enabled': 'Compte activé',
  'user-unlocked': 'Compte débloqué',
  'user-extended': 'Compte prolongé',
  'account-compromised': 'Compte compromis',
  'role-changed': 'Changement de rôle',
  'group-created': 'Groupe créé',
  'group-changed': 'Changement de groupe',
  'group-deleted': 'Groupe supprimé',
  'aliases-changed': 'Alias modifiés',
  'policy-changed': 'Modification de politique',
  'token-created': 'Création de jeton',
  'token-revoked': 'Révocation de jeton',
  'domain-added': 'Domaine ajouté',
  'domain-verified': 'Domaine vérifié',
  'domain-removed': 'Domaine retiré',
  'entra-sync-changed': 'Réglage de la synchronisation Entra',
  'entra-sync-run': 'Synchronisation Entra',
  'entra-cutover': "Coupure d'Entra",
  'not-me': "« Ce n'est pas moi »",
  'alert-dismissed': 'Alerte fermée',
};
