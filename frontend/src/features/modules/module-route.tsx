import type { ReactElement } from 'react';
import { Navigate } from 'react-router-dom';
import { PageLoader } from '@/components/common/page-loader';
import { Button } from '@/components/ui/button';
import { isNavGroup, visibleNavigation } from '@/config/navigation';
import { MODULE_KEYS } from '@/types/modules';
import { useEnabledModules } from './queries';

interface ModuleRouteProps {
  moduleKey: string;
  children: ReactElement;
}

export function ModuleRoute({ moduleKey, children }: ModuleRouteProps) {
  const enabled = useEnabledModules();

  if (enabled.isPending) {
    return <PageLoader />;
  }

  if (!enabled.data) {
    return <ModuleAccessError onRetry={() => void enabled.refetch()} />;
  }

  if (!enabled.data.includes(moduleKey)) {
    return <Navigate to="/indisponivel" replace />;
  }

  return children;
}

export function ModuleEntryRoute() {
  const enabled = useEnabledModules();

  if (enabled.isPending) return <PageLoader />;
  if (!enabled.data) return <ModuleAccessError onRetry={() => void enabled.refetch()} />;

  const items = visibleNavigation({ platformAdmin: false, enabledModules: enabled.data })
    .flatMap((entry) => isNavGroup(entry) ? entry.items : [entry]);
  const destination = items.find((item) => item.moduleKey === MODULE_KEYS.ATTENDANCE)
    ?? items.find((item) => item.moduleKey);

  return <Navigate to={destination?.to ?? '/perfil'} replace />;
}

function ModuleAccessError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 p-6 text-center">
      <p role="alert" className="text-sm text-muted-foreground">Não foi possível verificar seu acesso aos módulos.</p>
      <Button variant="outline" onClick={onRetry}>Tentar novamente</Button>
    </div>
  );
}
