import { PackageX } from 'lucide-react';
import { Link } from 'react-router-dom';
import { EmptyState } from '@/components/common/empty-state';
import { PageHeader } from '@/components/common/page-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

export function ModuleUnavailablePage() {
  return (
    <div className="space-y-5">
      <PageHeader title="Funcionalidade indisponível" />
      <Card className="p-4">
        <EmptyState
          icon={PackageX}
          title="Módulo indisponível para você"
          description="Fale com o administrador da sua organização para verificar seu acesso."
          action={<Button asChild><Link to="/inicio">Ir para o início</Link></Button>}
        />
      </Card>
    </div>
  );
}
