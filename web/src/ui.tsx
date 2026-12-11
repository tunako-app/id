import { type ReactNode, useEffect, useId, useRef } from 'react';
import type { User } from './api';
import { initials, REASON, STATUS } from './format';

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: (id: string) => ReactNode;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className="id-field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint ? <span className="id-small id-muted">{hint}</span> : null}
    </div>
  );
}

export function TextField(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  autoComplete?: string;
  hint?: string;
  required?: boolean;
  autoFocus?: boolean;
  inputMode?: 'numeric' | 'text';
  small?: boolean;
}) {
  return (
    <Field label={props.label} hint={props.hint}>
      {(id) => (
        <input
          id={id}
          className={`id-input${props.small ? ' id-input--small' : ''}`}
          type={props.type ?? 'text'}
          value={props.value}
          autoComplete={props.autoComplete}
          required={props.required}
          inputMode={props.inputMode}
          // biome-ignore lint/a11y/noAutofocus: the first field of a dialog or a sign-in step takes focus
          autoFocus={props.autoFocus}
          onChange={(e) => props.onChange(e.target.value)}
        />
      )}
    </Field>
  );
}

export function SelectField(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<[string, string]>;
}) {
  return (
    <Field label={props.label}>
      {(id) => (
        <select
          id={id}
          className="id-input id-input--small"
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
        >
          {props.options.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

/** A modal on the platform's own <dialog>: focus trap and Escape come with it. */
export function Dialog({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="id-dialog" onClose={onClose} aria-label={title}>
      {open ? (
        <div className="id-stack">
          <h2 className="id-h2">{title}</h2>
          {children}
        </div>
      ) : null}
    </dialog>
  );
}

export function Switch({
  checked,
  onChange,
  title,
  hint,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  title: string;
  hint?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="id-switch"
      onClick={() => onChange(!checked)}
    >
      <span>
        <strong>{title}</strong>
        {hint ? (
          <span className="id-small id-muted" style={{ display: 'block' }}>
            {hint}
          </span>
        ) : null}
      </span>
      <span className="id-switch__track" aria-hidden="true" />
    </button>
  );
}

export function Avatar({ name }: { name: string }) {
  return (
    <span className="id-avatar" aria-hidden="true">
      {initials(name)}
    </span>
  );
}

export function StatusBadge({ user }: { user: Pick<User, 'status' | 'disabledReason'> }) {
  if (user.status === 'disabled') {
    return (
      <span
        className={`id-badge ${user.disabledReason === 'compromised' ? 'id-badge--bad' : 'id-badge--warn'}`}
      >
        {REASON[user.disabledReason ?? 'admin']}
      </span>
    );
  }
  return (
    <span className={`id-badge ${user.status === 'active' ? 'id-badge--ok' : 'id-badge--info'}`}>
      {STATUS[user.status]}
    </span>
  );
}

export function Note({ children, tone }: { children: ReactNode; tone?: 'warn' | 'ok' }) {
  return (
    <div className={`id-note${tone ? ` id-note--${tone}` : ''}`} role={tone === 'warn' ? 'alert' : undefined}>
      <div>{children}</div>
    </div>
  );
}

export const ErrorText = ({ error }: { error: string | null }) =>
  error ? (
    <p className="id-error" role="alert">
      {error}
    </p>
  ) : null;

/** Confirms by asking again: a destructive button turns into "Confirmer" for a moment. */
export function ask(message: string): boolean {
  return window.confirm(message);
}
