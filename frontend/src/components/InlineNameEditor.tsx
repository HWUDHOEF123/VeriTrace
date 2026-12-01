import { Pencil } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { inlineName } from '../i18n/zh-CN/inline-name';
import './inline-name-editor.css';

interface InlineNameEditorProps {
  value: string;
  editLabel: string;
  inputLabel: string;
  children: ReactNode;
  className?: string;
  maxLength?: number;
  originalName?: string;
  onEditStart?: () => void;
  onSave?: (name: string) => Promise<boolean>;
  onRestore?: () => Promise<boolean>;
}

export function InlineNameEditor({
  value, editLabel, inputLabel, children, className = '', maxLength, originalName, onEditStart, onSave, onRestore,
}: InlineNameEditorProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pencilRef = useRef<HTMLButtonElement>(null);
  const initialName = useRef(value);
  const saving = useRef(false);
  const composing = useRef(false);
  const refocusPencil = useRef(false);
  const errorId = useId();
  const editing = draft !== null;
  const showOriginal = originalName !== undefined && originalName !== value;

  useLayoutEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else if (refocusPencil.current) {
      refocusPencil.current = false;
      pencilRef.current?.focus();
    }
  }, [editing]);

  const close = useCallback((returnFocus: boolean) => {
    refocusPencil.current = returnFocus;
    composing.current = false;
    setDraft(null);
    setError(null);
  }, []);

  const persist = useCallback(async (write: () => Promise<boolean>, failureMessage: string) => {
    // Pointerdown, blur, and Enter can arrive before React commits the pending state.
    if (saving.current) return false;
    saving.current = true;
    setPending(true);
    setError(null);
    try {
      if (await write()) return true;
    } catch {
      // Keep the current draft available for retry.
    } finally {
      saving.current = false;
      setPending(false);
    }
    setError(failureMessage);
    return false;
  }, []);

  const commit = useCallback(async (reason: 'enter' | 'blur' | 'outside') => {
    if (draft === null || !onSave || saving.current) return;
    const name = draft.trim();
    if (!name) {
      setError(inlineName.required);
      return;
    }
    if (name === initialName.current.trim() || name === value.trim()) {
      close(reason === 'enter');
      return;
    }
    if (maxLength !== undefined && [...name].length > maxLength) {
      setError(inlineName.maxLength(maxLength));
      return;
    }
    if (await persist(() => onSave(name), inlineName.saveError)) {
      close(reason === 'enter' && document.activeElement === inputRef.current);
    }
  }, [close, draft, maxLength, onSave, persist, value]);

  useEffect(() => {
    if (!editing) return;
    const handleOutsidePointer = (event: PointerEvent) => {
      if (document.activeElement === inputRef.current && event.target instanceof Node &&
        !rootRef.current?.contains(event.target) && !composing.current) {
        void commit('outside');
      }
    };
    // Canvas and navigation actions may change the selection before focus moves.
    document.addEventListener('pointerdown', handleOutsidePointer, true);
    return () => document.removeEventListener('pointerdown', handleOutsidePointer, true);
  }, [commit, editing]);

  return (
    <div ref={rootRef} className={`vt-inline-name ${className}`} data-editing={editing}>
      <div className="vt-inline-name-line">
        <div className="vt-inline-name-field">
          <div className="vt-inline-name-display" inert={editing} aria-hidden={editing || undefined}>{children}</div>
          {editing && (
            <input
              ref={inputRef}
              type="text"
              className="vt-inline-name-input"
              aria-label={inputLabel}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? errorId : undefined}
              value={draft}
              readOnly={pending}
              onChange={(event) => {
                if (saving.current) return;
                setDraft(event.target.value);
                setError(null);
              }}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onBlur={() => void commit('blur')}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== 'Escape') return;
                event.stopPropagation();
                if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                if (event.key === 'Enter') void commit('enter');
                else if (!saving.current) close(true);
              }}
            />
          )}
        </div>
        {onSave && (
          <button
            ref={pencilRef}
            type="button"
            className="vt-inline-name-pencil"
            aria-label={editLabel}
            title={editLabel}
            disabled={editing || pending}
            onClick={() => {
              initialName.current = value;
              onEditStart?.();
              setError(null);
              setDraft(value);
            }}
          >
            <Pencil size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      {showOriginal && (
        <div className="vt-inline-name-original">
          <span>{inlineName.originalName(originalName)}</span>
          {!editing && onRestore && (
            <button type="button" className="vt-inline-name-restore" disabled={pending}
              onClick={() => void persist(onRestore, inlineName.restoreError)}>
              {inlineName.restore}
            </button>
          )}
        </div>
      )}
      {error && <p id={errorId} role="alert" className="vt-inline-name-error">{error}</p>}
    </div>
  );
}
