import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

export function Select({
  label,
  children,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <select
        className="h-10 rounded-lg border border-border bg-surface px-2 outline-none focus:border-brand"
        {...props}
      >
        {children}
      </select>
    </label>
  );
}

export function Check({
  label,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" className="size-4 accent-brand" {...props} />
      {label}
    </label>
  );
}

export function Actions({ onEdit, onDelete }: { onEdit: () => void; onDelete: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex gap-1">
      <button
        type="button"
        className="rounded px-2 py-1 text-xs text-brand hover:bg-border/50"
        onClick={onEdit}
      >
        {t('models.edit')}
      </button>
      <button
        type="button"
        className="rounded px-2 py-1 text-xs text-danger hover:bg-danger/10"
        onClick={onDelete}
      >
        {t('models.delete')}
      </button>
    </div>
  );
}
