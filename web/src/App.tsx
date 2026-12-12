import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TunakoApp } from '@tunako/react';
import { BrowserRouter, Navigate, Route, Routes, useParams } from 'react-router';
import { Devices, Locale, Profile, Security } from './Account';
import { Audit } from './AdminAudit';
import { Groups } from './AdminGroups';
import { Policies } from './AdminPolicies';
import { Sources } from './AdminSources';
import { UserDetail, Users } from './AdminUsers';
import { Shell } from './Shell';
import { SignIn } from './SignIn';
import { NotMe, Welcome } from './Welcome';

/** `/r/<urn>` is where a card leads: a user opens their file, a team opens the groups. */
function Resolve() {
  const { '*': rest = '' } = useParams();
  const id = rest.split(':').pop() ?? '';
  if (rest.includes(':id:user:')) return <Navigate to={`/admin/users/${id}`} replace />;
  if (rest.includes(':id:team:')) return <Navigate to="/admin/groups" replace />;
  return <Navigate to="/account" replace />;
}

// The sign-in pages run before there is a session, so they have a query client of their own.
const publicClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });

export function App() {
  return (
    <QueryClientProvider client={publicClient}>
      <BrowserRouter>
        <Routes>
          {/* Public: the person has no token yet. */}
          <Route path="/sign-in" element={<SignIn />} />
          <Route path="/welcome" element={<Welcome />} />
          <Route path="/not-me" element={<NotMe />} />
          {/* Signed in with ID's own OIDC client, like every other app. */}
          <Route
            path="/*"
            element={
              <TunakoApp>
                <SignedIn />
              </TunakoApp>
            }
          />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

function SignedIn() {
  return (
    <Routes>
      <Route path="/callback" element={<Navigate to="/account" replace />} />
      <Route path="/account" element={<Shell section="account" />}>
        <Route index element={<Navigate to="security" replace />} />
        <Route path="profile" element={<Profile />} />
        <Route path="security" element={<Security />} />
        <Route path="devices" element={<Devices />} />
        <Route path="locale" element={<Locale />} />
      </Route>
      <Route path="/admin" element={<Shell section="admin" />}>
        <Route index element={<Navigate to="users" replace />} />
        <Route path="users" element={<Users />} />
        <Route path="users/:id" element={<UserDetail />} />
        <Route path="groups" element={<Groups />} />
        <Route path="sources" element={<Sources />} />
        <Route path="policies" element={<Policies />} />
        <Route path="audit" element={<Audit />} />
      </Route>
      <Route path="/r/*" element={<Resolve />} />
      <Route path="*" element={<Navigate to="/account" replace />} />
    </Routes>
  );
}
