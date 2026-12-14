import { StrictMode, useMemo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { buildModel, isStatusFilter, readPayload, selectedTarget, type ReportModel } from './data.ts';
import { ListView } from './list.tsx';
import { bindRouteListeners, useRoute } from './route.ts';
import { TestView } from './test.tsx';
import { ThemeSwitch } from './theme.tsx';
import { Logo } from './ui.tsx';
import './styles.css';

/** Routes the hash to the run page or one test's page. */
function App({ model }: { model: ReportModel }) {
  const route = useRoute();
  const testId = route.get('test');
  const result = useMemo(() => (testId === null ? undefined : model.results.find((candidate) => candidate.id === testId)), [model, testId]);
  const status = route.get('status');
  // A target the report carries no results for drops the way an unknown status does, so a hand-edited link cannot invent a view.
  const targetId = selectedTarget(model.targetIds, route.get('target'));
  return result === undefined ? (
    <ListView model={model} status={isStatusFilter(status) ? status : 'all'} search={route.get('q') ?? ''} target={targetId} />
  ) : (
    <TestView model={model} result={result} attemptParam={route.get('attempt')} tabParam={route.get('tab')} />
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-[90rem] flex-col gap-e2e-4 px-e2e-3 py-e2e-4">
      <header className="flex items-center justify-between gap-e2e-2">
        <a href="#" className="w-fit text-shade-100" aria-label="All tests">
          <Logo className="h-e2e-3" />
        </a>
        <ThemeSwitch />
      </header>
      {children}
    </div>
  );
}

// Set the saved theme before first render so a light or dark choice never flashes the other.
try {
  const theme = localStorage.getItem('e2e-report-theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch {
  // Storage can be off in sandboxed frames or private windows.
}

bindRouteListeners();

const payload = readPayload();
const root = document.getElementById('root');
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <Shell>
        {payload === undefined ? (
          <p className="type-caption text-shade-500">this page holds no report. the e2e html reporter fills it at the end of a run.</p>
        ) : (
          <App model={buildModel(payload)} />
        )}
      </Shell>
    </StrictMode>,
  );
}
