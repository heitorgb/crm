import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const optionClassName =
  'flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors hover:bg-surface-hover sm:min-h-0 [@media(pointer:coarse)]:min-h-11';

export interface MemberAccessOption {
  id: string;
  name: string;
}

interface MemberAccessDialogProps {
  title: string;
  description: string;
  options: MemberAccessOption[];
  initialSelected: string[];
  initialRestricted?: boolean;
  initialCanViewUberDeliveries?: boolean;
  error?: string | null;
  saving: boolean;
  onCancel: () => void;
  onSave: (selected: string[], restricted: boolean, canViewUberDeliveries?: boolean) => void;
}

export function MemberAccessDialog({
  title,
  description,
  options,
  initialSelected,
  initialRestricted,
  initialCanViewUberDeliveries,
  error,
  saving,
  onCancel,
  onSave,
}: MemberAccessDialogProps) {
  const [selected, setSelected] = useState<string[]>(initialSelected);
  const [restricted, setRestricted] = useState(initialRestricted ?? false);
  const [canViewUberDeliveries, setCanViewUberDeliveries] = useState(initialCanViewUberDeliveries);
  const choosingModules = initialRestricted !== undefined;

  const toggle = (id: string): void => {
    setSelected((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onCancel(); }}>
      <DialogContent fitViewport>
        <DialogHeader className="shrink-0 py-4 pr-12">
          <DialogTitle className="line-clamp-2 leading-snug [overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-1 pb-3">
          {choosingModules && (
            <fieldset disabled={saving} className="min-w-0">
              <legend className="mb-1 text-sm font-medium">Tipo de acesso</legend>
              <label className={optionClassName}>
                <input
                  type="radio"
                  name="module-access"
                  className="size-5 shrink-0 accent-primary"
                  checked={!restricted}
                  onChange={() => setRestricted(false)}
                />
                Todos os módulos habilitados na organização
              </label>
              <label className={optionClassName}>
                <input
                  type="radio"
                  name="module-access"
                  className="size-5 shrink-0 accent-primary"
                  checked={restricted}
                  onChange={() => setRestricted(true)}
                />
                Apenas os módulos selecionados
              </label>
            </fieldset>
          )}
          {(!choosingModules || restricted) && (
            <fieldset disabled={saving} className="min-w-0">
              {options.map((option) => (
                <label key={option.id} className={optionClassName}>
                  <input
                    type="checkbox"
                    checked={selected.includes(option.id)}
                    onChange={() => toggle(option.id)}
                    className="size-5 shrink-0 cursor-pointer rounded border-border accent-primary"
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{option.name}</span>
                </label>
              ))}
              {choosingModules && selected.length === 0 && (
                <p className="px-2 py-2 text-sm text-muted-foreground">
                  O usuário ficará sem acesso aos módulos controláveis.
                </p>
              )}
            </fieldset>
          )}
          {initialCanViewUberDeliveries !== undefined && (
            <label className={optionClassName}>
              <input
                type="checkbox"
                checked={canViewUberDeliveries}
                onChange={(event) => setCanViewUberDeliveries(event.target.checked)}
                disabled={saving}
                className="size-5 shrink-0 cursor-pointer rounded border-border accent-primary"
              />
              Visualizar entregas da Uber
            </label>
          )}
        </div>
        <div className="shrink-0 space-y-2 border-t border-border py-3">
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button className="h-11 flex-1 sm:flex-none" variant="outline" onClick={onCancel} disabled={saving}>
              Cancelar
            </Button>
            <Button
              className="h-11 flex-1 sm:flex-none"
              onClick={() => onSave(
                choosingModules && !restricted ? [] : selected,
                restricted,
                canViewUberDeliveries === initialCanViewUberDeliveries ? undefined : canViewUberDeliveries,
              )}
              disabled={saving}
            >
              Salvar
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
