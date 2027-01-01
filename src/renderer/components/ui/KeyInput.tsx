import { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import type { InputHTMLAttributes } from 'react';
import { FOCUS_RING } from '../focusRing';
import Input from './Input';
import { BOT_SECRET_LIMITS } from '../../../shared/botSecret';

export type KeyInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> & {
  value: string;
  onValueChange: (value: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

/** How many lines a key has; 0 for one line, with or without a break at its
 *  ends. Pure. */
export function keyLines(value: string): number {
  return /[\r\n]/.test(value.trim()) ? value.replace(/(?:\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/).length : 0;
}

/**
 * A password field that also takes a key of several lines (a key file). A
 * one-line field makes a space of each line break that is pasted, and such a
 * key does not work so: here it is held exactly as pasted or dropped. It
 * stays as hidden as any password, so it is not edited in place: a line says
 * how many lines it has, a paste replaces it, Backspace or Clear empties it.
 * One line with a break at its end is one line, as in any field.
 */
const KeyInput = forwardRef<HTMLInputElement, KeyInputProps>(function KeyInput(
  { value, onValueChange, t, onKeyDown, disabled, className = '', ...rest },
  ref,
) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current as HTMLInputElement);
  const [tooLong, setTooLong] = useState(false);
  const lines = keyLines(value);
  const change = (next: string) => {
    setTooLong(false);
    onValueChange(next);
  };
  /** False: the field takes the text itself. */
  const take = (text: string): boolean => {
    if (disabled || (lines === 0 && keyLines(text) === 0)) return false;
    const el = input.current;
    const next = lines > 0 ? (keyLines(text) > 0 ? text : text.replace(/[\r\n]/g, ''))
      : value.slice(0, el?.selectionStart ?? 0) + text + value.slice(el?.selectionEnd ?? value.length);
    // Never a part of a key: one that is too long is not taken.
    if (next.length > BOT_SECRET_LIMITS.VALUE_MAX) setTooLong(true);
    else if (next) change(next);
    return true;
  };
  return (
    <div className={`flex min-w-0 flex-col gap-1 ${className}`}>
      <Input
        {...rest}
        ref={input}
        type="password"
        autoComplete="off"
        spellCheck={false}
        maxLength={BOT_SECRET_LIMITS.VALUE_MAX}
        disabled={disabled}
        readOnly={lines > 0}
        value={value.replace(/[\r\n]/g, '')}
        onChange={(e) => change(e.target.value)}
        onPaste={(e) => { if (take(e.clipboardData.getData('text/plain'))) e.preventDefault(); }}
        onDrop={(e) => { if (take(e.dataTransfer.getData('text/plain'))) e.preventDefault(); }}
        onKeyDown={(e) => {
          if (lines > 0 && (e.key === 'Backspace' || e.key === 'Delete')) {
            e.preventDefault();
            change('');
            return;
          }
          onKeyDown?.(e);
        }}
        className="w-full"
      />
      {lines > 0 && (
        <span className="flex items-center gap-2 text-[12px] text-[var(--text-sub)]">
          <span role="status" data-key-lines>{t('botSecret.keyLines', { lines })}</span>
          <button type="button" disabled={disabled} data-key-clear onClick={() => { change(''); input.current?.focus(); }} className={`rounded underline underline-offset-2 hover:text-[var(--text-main)] ${FOCUS_RING}`}>{t('botSecret.keyClear')}</button>
        </span>
      )}
      {tooLong && <span role="alert" className="text-[12px] text-[var(--accent-red)]">{t('botSecret.keyTooLong', { max: BOT_SECRET_LIMITS.VALUE_MAX })}</span>}
    </div>
  );
});

export default KeyInput;
