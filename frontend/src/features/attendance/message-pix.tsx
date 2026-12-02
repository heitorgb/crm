import { useState } from 'react';
import { Check, Copy, KeyRound } from 'lucide-react';

const KEY_LABELS: Record<string, string> = {
  CPF: 'CPF',
  CNPJ: 'CNPJ',
  EMAIL: 'E-mail',
  PHONE: 'Telefone',
  EVP: 'Chave aleatória',
};

function displayKey(key: string, type: string): string {
  const compact = key.replace(/[./-]/g, '');
  if (type === 'CPF' && /^\d{11}$/.test(compact)) {
    return compact.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  }
  if (type === 'CNPJ' && /^[a-z0-9]{12}\d{2}$/i.test(compact)) {
    return compact.replace(/^(..)(...)(...)(....)(..)$/, '$1.$2.$3/$4-$5');
  }
  return key;
}

export function MessagePix({ value }: { value: unknown }) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const pix = value && typeof value === 'object' ? value as Record<string, unknown> : null;
  const key = typeof pix?.key === 'string' ? pix.key : '';
  const type = typeof pix?.keyType === 'string' ? pix.keyType : '';
  const merchantName = typeof pix?.merchantName === 'string' ? pix.merchantName : 'Chave Pix';
  const label = Object.hasOwn(KEY_LABELS, type) ? KEY_LABELS[type] : 'Chave Pix';
  if (!key) return <span>Chave Pix</span>;

  async function copyKey(): Promise<void> {
    try {
      await navigator.clipboard.writeText(key);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('error');
    }
  }

  return (
    <div className="w-72 max-w-full overflow-hidden rounded-md border border-border bg-surface text-left">
      <div className="flex items-center gap-2.5 px-3 py-2">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
          <KeyRound className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 space-y-0.5">
          <p className="font-semibold [overflow-wrap:anywhere]">{merchantName}</p>
          <p className="select-text text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {label}: {displayKey(key, type)}
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => void copyKey()}
        className="flex min-h-10 w-full items-center justify-center gap-1.5 border-t border-border px-3 py-1.5 text-sm font-medium text-primary transition-colors hover:bg-surface-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
      >
        {copyStatus === 'copied' ? <Check className="size-4" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
        <span aria-live="polite">{copyStatus === 'copied' ? 'Chave Pix copiada' : 'Copiar chave Pix'}</span>
      </button>
      {copyStatus === 'error' && (
        <p role="status" className="px-3 pb-2 text-xs text-danger">Não foi possível copiar. Selecione a chave para copiar manualmente.</p>
      )}
    </div>
  );
}
