import { dialogEventHandler } from '../shared/dialogEvents';
import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { focusEditor } from '../shared/editorFocus';
import './confirm-action.css';

type Confirmation = {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  option?: { label: string; uncheckedMessage: string; uncheckedConfirmLabel: string };
};

type Decision = false | 'checked' | 'unchecked';
let open = false;

/** Keep confirmation and keyboard focus in the renderer, including on Windows. */
export async function confirmAction(options: Omit<Confirmation, 'option'>): Promise<boolean> {
  return Boolean(await confirmWithOption(options));
}

export function confirmWithOption(options: Confirmation): Promise<Decision> {
  // One confirmation must never authorize a second, different action.
  if (open) return Promise.resolve(false);
  open = true;
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const surface = previous?.closest('.app')
    ?? document.querySelector('.app') ?? document.body;
  const container = document.createElement('div');
  surface.append(container);
  const root = createRoot(container);
  return new Promise(resolve => {
    let finished = false;
    const finish = (confirmed: Decision) => {
      if (finished) return;
      finished = true;
      // Unmount outside React's event/commit stack, before resuming the action.
      queueMicrotask(() => {
        root.unmount();
        container.remove();
        open = false;
        resolve(confirmed);
      });
    };
    root.render(<ConfirmationDialog {...options} previous={previous} onFinish={finish} />);
  });
}

function ConfirmationDialog({ title, message, confirmLabel, cancelLabel, option, previous, onFinish }:
  Confirmation & { previous: HTMLElement | null; onFinish(confirmed: Decision): void }) {
  const [checked, setChecked] = useState(true);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => {
      const ownsFocus = node.contains(document.activeElement);
      node.close();
      if (!ownsFocus) return;
      // Context-menu items disappear before this dialog opens. Return to the
      // visible composer in that case, rather than a removed menu element.
      const target = previous?.isConnected && previous.checkVisibility() && !previous.closest('[inert]')
        && previous !== document.body ? previous
        : Array.from(document.querySelectorAll<HTMLElement>('[data-composer-input]'))
          .find(element => element.checkVisibility() && !element.closest('[inert]'));
      if (target) focusEditor(target);
    };
  }, []);
  return <dialog ref={dialog} className="confirm-action-dialog" aria-labelledby="confirm-action-title"
    aria-describedby="confirm-action-message" onCancel={dialogEventHandler(event => { event.preventDefault(); onFinish(false); })}
    onClose={dialogEventHandler(() => onFinish(false))} onKeyDown={event => event.stopPropagation()}>
    <h2 id="confirm-action-title">{title}</h2>
    <p id="confirm-action-message" aria-live="polite">{option && !checked ? option.uncheckedMessage : message}</p>
    {option && <label className="confirm-action-option">
      <input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />
      {option.label}
    </label>}
    <footer>
      <button ref={cancel} type="button" className="secondary-button" onClick={() => onFinish(false)}>{cancelLabel}</button>
      <button type="button" className="danger" onClick={() => onFinish(checked ? 'checked' : 'unchecked')}>
        {option && !checked ? option.uncheckedConfirmLabel : confirmLabel}
      </button>
    </footer>
  </dialog>;
}
