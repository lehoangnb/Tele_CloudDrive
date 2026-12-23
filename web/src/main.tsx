import '@fontsource/be-vietnam-pro/400.css';
import '@fontsource/be-vietnam-pro/500.css';
import '@fontsource/be-vietnam-pro/600.css';
import '@fontsource/be-vietnam-pro/700.css';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { lazy, StrictMode, Suspense, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { api, queryClient, type Me } from './api';
import { Browse, SearchPage, ViewPage } from './Browse';
import { useLang } from './i18n';
import { LinksPage } from './Links';
import { PublicPage } from './PublicPage';
import './pwa';
import { Shell } from './Shell';
import { SignIn } from './SignIn';
import './styles.css';
import { LoadError, Overlays } from './ui';

const Account = lazy(() => import('./Account'));
const Admin = lazy(() => import('./Admin'));

export interface Status {
  appName: string;
  needsSetup: boolean;
  registrationOpen: boolean;
  signedIn: boolean;
}

function App() {
  useLang();
  const status = useQuery({ queryKey: ['status'], queryFn: () => api<Status>('GET', '/api/status'), staleTime: Infinity });
  useEffect(() => {
    if (status.data) document.title = status.data.appName;
  }, [status.data]);
  if (status.isError) return <LoadError error={status.error} retry={() => status.refetch()} />;
  if (!status.data) return null;
  return (
    <Routes>
      <Route path="/s/:token/*" element={<PublicPage appName={status.data.appName} />} />
      <Route path="*" element={status.data.signedIn ? <SignedIn status={status.data} /> : <SignIn status={status.data} />} />
    </Routes>
  );
}

function SignedIn({ status }: { status: Status }) {
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<Me>('GET', '/api/me') });
  if (me.isError) return <LoadError error={me.error} retry={() => me.refetch()} />;
  if (!me.data) return null;
  return (
    <Shell me={me.data} appName={status.appName}>
      <Suspense>
        <Routes>
          <Route path="/" element={<Browse me={me.data} />} />
          <Route path="/folder/:id" element={<Browse me={me.data} />} />
          <Route path="/view/:view" element={<ViewPage me={me.data} />} />
          <Route path="/search" element={<SearchPage me={me.data} />} />
          <Route path="/links" element={<LinksPage />} />
          <Route path="/account" element={<Account me={me.data} />} />
          {me.data.role === 'admin' && <Route path="/admin/:tab?" element={<Admin me={me.data} />} />}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </Shell>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
        <Overlays />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
