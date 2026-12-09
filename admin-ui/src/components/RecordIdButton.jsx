import { truncateMiddle } from '../lib/format.js';

export function RecordIdButton({ id, kind, onOpen }) {
  if (!id) return <span className="text-slate-500">-</span>;
  return (
    <button type="button" onClick={onOpen} aria-label={`Open ${kind} ${id}`} title={id} className="record-id-button">
      {truncateMiddle(id, 4, 4)}
    </button>
  );
}
