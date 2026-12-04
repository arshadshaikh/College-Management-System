import { useState, useEffect } from 'react';
import api from '../api';

// Dot colour per step. Shift changes and unknown steps fall back to grey.
const DOT = {
  submitted:    'bg-blue-500',
  under_review: 'bg-amber-500',
  shortlisted:  'bg-purple-500',
  returned:     'bg-orange-500',
  approved:     'bg-green-500',
  rejected:     'bg-red-500',
  withdrawn:    'bg-gray-400',
};

const fmt = (iso) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};

// Steps of one application, from GET /applications/{id}/timeline.
// The backend decides what each viewer may see (students get "You" / "Admissions office").
export default function ApplicationTimeline({ applicationId }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(false);
    api.get(`/applications/${applicationId}/timeline`)
      .then(({ data }) => { if (!cancelled) setData(data); })
      .catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [applicationId]);

  if (error) return <p className="text-sm text-gray-500">Could not load the timeline.</p>;
  if (!data) return <p className="text-sm text-gray-400">Loading timeline…</p>;
  if (!data.events.length) return <p className="text-sm text-gray-400">No steps recorded yet.</p>;

  return (
    <div>
      <ol className="space-y-0">
        {data.events.map((e, i) => {
          const last = i === data.events.length - 1;
          return (
            <li key={i} className="flex gap-3">
              <div className="flex flex-col items-center" aria-hidden="true">
                <span className={`w-3 h-3 rounded-full mt-1 shrink-0 ${DOT[e.status] ?? 'bg-gray-300'}`} />
                {!last && <span className="flex-1 w-px bg-gray-200 my-1" />}
              </div>
              <div className={last ? 'pb-1' : 'pb-5'}>
                <div className="text-sm font-medium text-gray-900">{e.label}</div>
                {e.note && (
                  <p className="text-sm text-gray-700 mt-0.5">“{e.note}”</p>
                )}
                {e.detail && <p className="text-sm text-gray-600 mt-0.5">{e.detail}</p>}
                <p className="text-xs text-gray-500 mt-1">
                  {e.approximate ? 'Around ' : ''}{fmt(e.at)}
                  {e.actor && <> · {e.actor}</>}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
      {data.partial && (
        <p className="mt-3 text-xs text-gray-400">
          This application was made before full history was kept, so some earlier steps may not be shown.
        </p>
      )}
    </div>
  );
}
