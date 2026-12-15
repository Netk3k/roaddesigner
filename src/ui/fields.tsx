import { useEffect, useState, type ReactNode } from 'react';

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <span className="field-control">{children}</span>
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

interface NumberFieldProps {
  value: number;
  onChange(v: number): void;
  min: number;
  max: number;
  step: number;
  unit?: string;
  testId?: string;
  disabled?: boolean;
}

/** Numeric input that tolerates partial typing ("3.") and only commits valid values. */
export function NumberInput({ value, onChange, min, max, step, unit, testId, disabled }: NumberFieldProps) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <span className="number-input">
      <input
        type="number"
        inputMode="decimal"
        value={text}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        data-testid={testId}
        onChange={(e) => {
          setText(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value !== '' && Number.isFinite(n) && n >= min && n <= max) onChange(n);
        }}
        onBlur={() => setText(String(value))}
      />
      {unit && <span className="unit">{unit}</span>}
    </span>
  );
}

/** A row of mutually exclusive buttons. */
export function Segmented<T extends string>({ value, options, onChange, testId }: {
  value: T;
  options: { value: T; label: string; title?: string }[];
  onChange(v: T): void;
  testId?: string;
}) {
  return (
    <div className="segmented wide" role="radiogroup">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className={value === o.value ? 'active' : ''}
          title={o.title}
          data-testid={testId ? `${testId}-${o.value}` : undefined}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Check({ checked, onChange, children, testId, disabled }: {
  checked: boolean;
  onChange(v: boolean): void;
  children: ReactNode;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} disabled={disabled} data-testid={testId} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  );
}
