import { lazy, Suspense, useState } from 'react';
import { formatStructuredDocument, parseStructuredDocument } from '../lib/structuredDocument.js';

const StructuredCodeEditor = lazy(() => import('./StructuredCodeEditor.jsx'));
const formats = ['json', 'yaml'];

export function StructuredEditor({
  label = 'Document',
  description,
  format = 'yaml',
  value,
  onChange,
  readOnly = false,
  minHeight = '240px',
  actions
}) {
  const [feedback, setFeedback] = useState(null);
  const editorLabel = `${label} ${format.toUpperCase()}`;

  function updateText(text, next = format) {
    setFeedback(null);
    onChange(text, next);
  }

  function changeFormat(next) {
    if (next === format) return;
    try {
      updateText(formatStructuredDocument(parseStructuredDocument(value, format), next), next);
    } catch (error) {
      setFeedback({ error: true, message: error.message });
    }
  }

  async function copyJson() {
    try {
      const json = formatStructuredDocument(parseStructuredDocument(value, format), 'json');
      await navigator.clipboard.writeText(json);
      setFeedback({ message: 'JSON copied.' });
    } catch (error) {
      setFeedback({ error: true, message: error.message || 'Could not copy JSON.' });
    }
  }

  return (
    <div className="structured-editor">
      <div className="structured-editor-header">
        <div>
          <span className="block text-sm font-semibold text-ink">{editorLabel}</span>
          {description ? <p className="mt-0.5 text-xs text-muted">{description}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Editor format" className="flex gap-0.5 rounded border border-panel-line bg-white p-0.5">
            {formats.map((item) => (
              <button key={item} type="button" onClick={() => changeFormat(item)} aria-pressed={format === item} className={`btn-tab ${format === item ? 'btn-tab-active' : 'btn-tab-idle'}`}>
                {item.toUpperCase()}
              </button>
            ))}
          </div>
          <button type="button" onClick={copyJson} className="btn-secondary">Copy JSON</button>
          {actions}
        </div>
      </div>
      <Suspense fallback={<p className="p-4 text-sm text-muted" style={{ minHeight }}>Loading editor...</p>}>
        <StructuredCodeEditor label={editorLabel} format={format} value={value} onChange={updateText} readOnly={readOnly} minHeight={minHeight} />
      </Suspense>
      {feedback ? <p role={feedback.error ? 'alert' : 'status'} className={`whitespace-pre-wrap border-t border-panel-line px-3 py-2 text-xs ${feedback.error ? 'text-danger' : 'text-muted'}`}>{feedback.message}</p> : null}
    </div>
  );
}
