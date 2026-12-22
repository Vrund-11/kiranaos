import { ROLE_ENUM } from '@kiranaos/contracts';
import { cn } from '@kiranaos/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Store } from 'lucide-react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import './index.css';

const queryClient = new QueryClient();

export function AppShell() {
  return (
    <main className={cn('min-h-screen bg-[var(--color-background)] text-[var(--color-foreground)] p-6')}>
      <div className="mx-auto max-w-3xl rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-6">
        <div className="flex items-center gap-3">
          <Store className="h-6 w-6 text-[var(--color-accent)]" />
          <h1 className="text-xl font-semibold">KiranaOS</h1>
        </div>
        <p className="mt-2 text-sm text-[var(--color-muted-foreground)]">
          Foundation shell ready. Supported roles: {ROLE_ENUM.join(', ')}.
        </p>
      </div>
    </main>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Routes>
            <Route path="*" element={<AppShell />} />
          </Routes>
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
}
