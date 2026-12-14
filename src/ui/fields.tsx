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
