import { useQuery } from '@tanstack/react-query';
import { AppMark, TunakoBar, useIsAdmin, useUser } from '@tunako/react';
import { NavLink, Outlet, useLocation } from 'react-router';
import { type Me, useIdApi } from './api';
import { Note } from './ui';

export function useMe() {
  const api = useIdApi();
  return useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/api/me') });
}

/** The bar, ID's two sections, and the side menu of the section. */
export function Shell({ section }: { section: 'account' | 'admin' }) {
  const me = useMe();
  const user = useUser();
  const { pathname } = useLocation();
  const admin = useIsAdmin();
  const link = (to: string, label: string) => (
    <NavLink to={to} end={to.split('/').length <= 3 && !to.endsWith('users')}>
      {label}
    </NavLink>
  );
  return (
    <div className="id-shell">
      {/* ID serves its profile at /account/profile; Home's own routes are the bar's defaults. */}
      <TunakoBar
        paths={{ profile: '/account/profile' }}
        create={[
          { app: 'id', label: "Nouvelle clé d'accès", href: '/account/security' },
          ...(admin ? [{ app: 'id' as const, label: 'Nouveau groupe', href: '/admin/groups' }] : []),
        ]}
      />
      <nav className="id-sections" aria-label="Sections de ID">
        <span className="id-sections__name">
          <AppMark app="id" size={26} />
          ID
        </span>
        <NavLink to="/account" aria-current={section === 'account' ? 'page' : undefined}>
          Mon compte
        </NavLink>
        {admin ? (
          <NavLink to="/admin" aria-current={section === 'admin' ? 'page' : undefined}>
            Administration
          </NavLink>
        ) : null}
        <span style={{ flex: 1 }} />
        <span className="id-small id-muted" style={{ paddingBottom: 10 }}>
          {user.name}
        </span>
      </nav>
      <div className="id-body">
        {section === 'account' ? (
          <nav className="id-side" aria-label="Mon compte">
            <h2>Mon compte</h2>
            <NavLink to="/account/profile">Profil</NavLink>
            <NavLink to="/account/security">Sécurité</NavLink>
            <NavLink to="/account/devices">Appareils</NavLink>
            <NavLink to="/account/locale">Langue et fuseau</NavLink>
          </nav>
        ) : (
          <nav className="id-side" aria-label="Administration d'ID">
            <h2>Administration d'ID</h2>
            {link('/admin/users', 'Utilisateurs')}
            {link('/admin/groups', 'Groupes')}
            {link('/admin/sources', 'Sources et synchronisation')}
            {link('/admin/policies', 'Politiques')}
            {link('/admin/audit', "Journal d'audit")}
          </nav>
        )}
        <main className="id-main" key={pathname}>
          {section === 'admin' && me.data && !admin ? (
            <Note tone="warn">Cette section est réservée aux administrateurs.</Note>
          ) : (
            <Outlet />
          )}
        </main>
      </div>
    </div>
  );
}
