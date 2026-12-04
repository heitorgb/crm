import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { LayoutGrid, Plus, Store, Trash2, Users } from 'lucide-react';
import { ConfirmDialog } from '@/components/common/confirm-dialog';
import { EmptyState } from '@/components/common/empty-state';
import { StatusBadge } from '@/components/common/status-badge';
import { UserAvatar } from '@/components/common/user-avatar';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth-store';
import type { Role } from '@/types/auth';
import type { Member } from '@/types/settings';
import { MemberForm } from './member-form';
import { MemberAccessDialog, type MemberAccessOption } from './member-access-dialog';
import { useManagedMembers, useRemoveMember, useUpdateMember } from './queries';

const roleLabel: Record<Role, string> = {
  OWNER: 'Proprietário',
  ADMIN: 'Administrador',
  USER: 'Usuário',
};

type AccessKind = 'stores' | 'modules';

const accessCopy: Record<AccessKind, {
  all: string;
  title: string;
  description: string;
  error: string;
}> = {
  stores: {
    all: 'Todas as lojas',
    title: 'Lojas',
    description: 'O usuário verá apenas os pedidos dessas lojas e as conversas do WhatsApp vinculado a elas. Sem nenhuma loja marcada, ele acessa todas.',
    error: 'Não foi possível alterar as lojas do usuário.',
  },
  modules: {
    all: 'Todos os módulos',
    title: 'Permissões de acesso',
    description: 'Escolha os módulos e as permissões deste usuário.',
    error: 'Não foi possível alterar os módulos do usuário.',
  },
};

function accessIds(member: Member, kind: AccessKind): string[] {
  return kind === 'stores' ? member.storeIds : member.moduleKeys;
}

function accessLabel(member: Member, kind: AccessKind, options: MemberAccessOption[]): string {
  const ids = accessIds(member, kind);
  if (kind === 'modules') {
    if (!member.moduleAccessRestricted) return accessCopy.modules.all;
    const available = options.filter((option) => ids.includes(option.id));
    if (available.length === 0) return 'Sem módulos liberados';
    if (available.length === 1) return available[0].name;
    return `${available.length} módulos`;
  }
  if (ids.length === 0) return accessCopy[kind].all;
  if (ids.length === 1) return options.find((option) => option.id === ids[0])?.name ?? '1 loja';
  return `${ids.length} lojas`;
}

export function TeamTab({ canManage }: { canManage: boolean }) {
  const tenantId = useAuthStore((state) => state.session?.tenant.id);
  const query = useManagedMembers();
  const updateMember = useUpdateMember();
  const removeMember = useRemoveMember();
  const [formOpen, setFormOpen] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<Member | null>(null);
  const [editingAccess, setEditingAccess] = useState<{ member: Member; kind: AccessKind } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const storesQuery = useQuery({
    queryKey: ['store-orders', 'manage-stores'],
    queryFn: () => apiRequest<MemberAccessOption[]>('/store-orders/stores/manage'),
    enabled: canManage,
    retry: false,
  });
  const modulesQuery = useQuery({
    queryKey: ['modules', 'grantable', tenantId],
    queryFn: async () =>
      (await apiRequest<Array<{ key: string; name: string }>>('/modules/grantable'))
        .map((module) => ({ id: module.key, name: module.name })),
    enabled: canManage,
    retry: false,
  });
  const accessOptions: Record<AccessKind, MemberAccessOption[]> = {
    stores: storesQuery.data ?? [],
    modules: modulesQuery.data ?? [],
  };
  const showStores = canManage && accessOptions.stores.length > 0;
  const editingOptions = editingAccess?.kind === 'modules'
    ? [
        ...accessOptions.modules,
        ...editingAccess.member.moduleKeys
          .filter((key) => !accessOptions.modules.some((option) => option.id === key))
          .map((key) => ({ id: key, name: `${key} (desativado na organização)` })),
      ]
    : accessOptions.stores;

  const handleError = (caught: unknown, fallback: string): void => {
    setError(caught instanceof ApiError ? caught.message : fallback);
  };

  const handleAccessSave = async (
    member: Member,
    kind: AccessKind,
    selected: string[],
    restricted: boolean,
    canViewUberDeliveries?: boolean,
  ): Promise<void> => {
    setAccessError(null);
    try {
      await updateMember.mutateAsync({
        id: member.id,
        input: kind === 'stores'
          ? { storeIds: selected }
          : {
              moduleAccessRestricted: restricted,
              moduleKeys: selected,
              ...(canViewUberDeliveries !== undefined ? { canViewUberDeliveries } : {}),
            },
      });
      setEditingAccess(null);
    } catch (caught) {
      setAccessError(caught instanceof ApiError ? caught.message : accessCopy[kind].error);
    }
  };

  const accessButton = (member: Member, kind: AccessKind, className: string) =>
    member.role === 'USER' ? (
      <div className="space-y-1">
        <Button
          variant="outline"
          size="sm"
          className={className}
          onClick={() => {
            setAccessError(null);
            setEditingAccess({ member, kind });
          }}
          disabled={updateMember.isPending || (kind === 'modules' && !modulesQuery.isSuccess)}
          aria-label={`${accessCopy[kind].title} de ${member.name}`}
        >
          {kind === 'stores' ? <Store /> : <LayoutGrid />}
          {kind === 'modules' ? 'Editar acesso' : accessLabel(member, kind, accessOptions[kind])}
        </Button>
        {kind === 'modules' && modulesQuery.isSuccess && (
          <p className="text-xs text-muted-foreground">{accessLabel(member, kind, accessOptions[kind])}</p>
        )}
      </div>
    ) : (
      <span className="text-xs text-muted-foreground">{accessCopy[kind].all}</span>
    );

  const handleRoleChange = async (member: Member, role: Role): Promise<void> => {
    setError(null);
    try {
      await updateMember.mutateAsync({ id: member.id, input: { role } });
    } catch (caught) {
      handleError(caught, 'Não foi possível alterar o papel.');
    }
  };

  const handleActiveChange = async (member: Member, active: boolean): Promise<void> => {
    setError(null);
    try {
      await updateMember.mutateAsync({ id: member.id, input: { active } });
    } catch (caught) {
      handleError(caught, 'Não foi possível alterar o status.');
    }
  };

  const confirmRemove = async (): Promise<void> => {
    if (!pendingRemove) {
      return;
    }
    setError(null);
    try {
      await removeMember.mutateAsync(pendingRemove.id);
      setPendingRemove(null);
    } catch (caught) {
      handleError(caught, 'Não foi possível remover o usuário.');
      setPendingRemove(null);
    }
  };

  const members = query.data ?? [];

  return (
    <Card>
      <CardHeader className="flex-col items-start gap-3 space-y-0 sm:flex-row sm:justify-between">
        <div>
          <CardTitle>Equipe</CardTitle>
          <CardDescription>Usuários com acesso a esta organização.</CardDescription>
        </div>
        {canManage ? (
          <Button onClick={() => setFormOpen(true)}>
            <Plus />
            Adicionar usuário
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? <p className="text-xs font-medium text-danger">{error}</p> : null}
        {canManage && modulesQuery.isError && (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-sm text-danger">Não foi possível carregar os módulos da organização.</p>
            <Button variant="outline" size="sm" onClick={() => void modulesQuery.refetch()}>
              Tentar novamente
            </Button>
          </div>
        )}

        {query.isPending ? (
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, index) => (
              <Skeleton key={index} className="h-12 w-full" />
            ))}
          </div>
        ) : query.isError ? (
          <p className="text-sm text-danger">Não foi possível carregar a equipe.</p>
        ) : members.length === 0 ? (
          <EmptyState icon={Users} title="Nenhum usuário" description="Adicione o primeiro usuário." />
        ) : (
          <>
            <div className="space-y-2 sm:hidden">
              {members.map((member) => (
                <div
                  key={member.id}
                  className="min-w-0 space-y-3 rounded-md border border-border p-3"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <UserAvatar
                      name={member.name}
                      src={member.avatarUrl}
                      authenticated
                      className="size-9 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-medium text-foreground">
                        {member.name}
                      </p>
                      <p className="break-all text-xs text-muted-foreground">{member.email}</p>
                    </div>
                  </div>

                  <div className="space-y-2">
                    {canManage ? (
                      <Select
                        value={member.role}
                        onValueChange={(value) => void handleRoleChange(member, value as Role)}
                        disabled={updateMember.isPending}
                      >
                        <SelectTrigger className="h-9 w-full" aria-label="Alterar papel">
                          <SelectValue>{roleLabel[member.role]}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="OWNER">Proprietário</SelectItem>
                          <SelectItem value="ADMIN">Administrador</SelectItem>
                          <SelectItem value="USER">Usuário</SelectItem>
                        </SelectContent>
                      </Select>
                    ) : (
                      <StatusBadge tone="secondary">{roleLabel[member.role]}</StatusBadge>
                    )}

                    {showStores ? accessButton(member, 'stores', 'w-full justify-start') : null}
                    {canManage ? accessButton(member, 'modules', 'w-full justify-start') : null}

                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        {canManage ? (
                          <Switch
                            checked={member.active}
                            onCheckedChange={(checked) => void handleActiveChange(member, checked)}
                            disabled={updateMember.isPending}
                            aria-label="Ativar ou desativar usuário"
                          />
                        ) : (
                          <StatusBadge tone={member.active ? 'success' : 'secondary'}>
                            {member.active ? 'Ativo' : 'Inativo'}
                          </StatusBadge>
                        )}
                        {canManage ? (
                          <span className="text-xs text-muted-foreground">
                            {member.active ? 'Ativo' : 'Inativo'}
                          </span>
                        ) : null}
                      </div>
                      {canManage ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-9 text-danger"
                          onClick={() => setPendingRemove(member)}
                          disabled={removeMember.isPending}
                          aria-label="Remover usuário"
                        >
                          <Trash2 />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div className="hidden overflow-hidden rounded-md border border-border sm:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Usuário</TableHead>
                    <TableHead>Papel</TableHead>
                    {showStores ? <TableHead>Lojas</TableHead> : null}
                    {canManage ? <TableHead>Acesso aos módulos</TableHead> : null}
                    <TableHead className="hidden sm:table-cell">Ativo</TableHead>
                    {canManage ? <TableHead className="text-right">Ações</TableHead> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {members.map((member) => (
                    <TableRow key={member.id}>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <UserAvatar
                            name={member.name}
                            src={member.avatarUrl}
                            authenticated
                            className="size-8"
                          />
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium text-foreground">
                              {member.name}
                            </div>
                            <div className="truncate text-xs text-muted-foreground">
                              {member.email}
                            </div>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        {canManage ? (
                          <Select
                            value={member.role}
                            onValueChange={(value) => void handleRoleChange(member, value as Role)}
                            disabled={updateMember.isPending}
                          >
                            <SelectTrigger className="h-8 w-[9.5rem]" aria-label="Alterar papel">
                              <SelectValue>{roleLabel[member.role]}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="OWNER">Proprietário</SelectItem>
                              <SelectItem value="ADMIN">Administrador</SelectItem>
                              <SelectItem value="USER">Usuário</SelectItem>
                            </SelectContent>
                          </Select>
                        ) : (
                          <StatusBadge tone="secondary">{roleLabel[member.role]}</StatusBadge>
                        )}
                      </TableCell>
                      {showStores ? <TableCell>{accessButton(member, 'stores', 'h-8')}</TableCell> : null}
                      {canManage ? <TableCell>{accessButton(member, 'modules', 'h-8')}</TableCell> : null}
                      <TableCell className="hidden sm:table-cell">
                        {canManage ? (
                          <Switch
                            checked={member.active}
                            onCheckedChange={(checked) => void handleActiveChange(member, checked)}
                            disabled={updateMember.isPending}
                            aria-label="Ativar ou desativar usuário"
                          />
                        ) : (
                          <StatusBadge tone={member.active ? 'success' : 'secondary'}>
                            {member.active ? 'Ativo' : 'Inativo'}
                          </StatusBadge>
                        )}
                      </TableCell>
                      {canManage ? (
                        <TableCell className="text-right">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8 text-danger"
                            onClick={() => setPendingRemove(member)}
                            disabled={removeMember.isPending}
                            aria-label="Remover usuário"
                          >
                            <Trash2 />
                          </Button>
                        </TableCell>
                      ) : null}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </CardContent>

      {canManage ? <MemberForm open={formOpen} onOpenChange={setFormOpen} /> : null}

      {editingAccess ? (
        <MemberAccessDialog
          title={`${accessCopy[editingAccess.kind].title} de ${editingAccess.member.name}`}
          description={accessCopy[editingAccess.kind].description}
          options={editingOptions}
          initialSelected={accessIds(editingAccess.member, editingAccess.kind)}
          initialRestricted={editingAccess.kind === 'modules' ? editingAccess.member.moduleAccessRestricted : undefined}
          initialCanViewUberDeliveries={editingAccess.kind === 'modules' ? editingAccess.member.canViewUberDeliveries : undefined}
          error={accessError}
          saving={updateMember.isPending}
          onCancel={() => setEditingAccess(null)}
          onSave={(selected, restricted, canViewUberDeliveries) => void handleAccessSave(
            editingAccess.member, editingAccess.kind, selected, restricted, canViewUberDeliveries,
          )}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(pendingRemove)}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title="Remover usuário"
        description={
          pendingRemove
            ? `${pendingRemove.name} perderá acesso a esta organização.`
            : undefined
        }
        confirmLabel="Remover"
        destructive
        loading={removeMember.isPending}
        onConfirm={() => void confirmRemove()}
      />
    </Card>
  );
}
