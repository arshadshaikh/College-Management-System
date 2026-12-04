import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import api from '../../api';
import { PORTAL } from '../../config/app';
import DataTable from '../../components/DataTable';
import ApplicationTimeline from '../../components/ApplicationTimeline';
import { useAuth } from '../../context/AuthContext';

const STATUS_STYLES = {
  submitted: 'bg-blue-50 text-blue-700', under_review: 'bg-amber-50 text-amber-700',
  shortlisted: 'bg-purple-50 text-purple-700', approved: 'bg-green-50 text-green-700',
  rejected: 'bg-red-50 text-red-700', withdrawn: 'bg-gray-100 text-gray-600', returned: 'bg-orange-50 text-orange-700',
};

// Statuses a student may still withdraw from. Keep in sync with ApplicationController@withdraw.
const WITHDRAWABLE = ['draft', 'submitted', 'returned'];

export default function MyApplications() {
  const { hasPrv } = useAuth();
  const [refreshKey, setRefreshKey] = useState(0);
  const [busyId, setBusyId] = useState(null);
  const [timelineRow, setTimelineRow] = useState(null);

  const withdraw = async (row) => {
    const name = row.program?.name ?? 'this program';
    if (!window.confirm(`Withdraw application ${row.application_no} for ${name}?\n\nThis cannot be undone. To apply again you will need to submit a new application.`)) return;
    setBusyId(row.id);
    try {
      await api.post(`/applications/${row.id}/withdraw`);
      toast.success('Application withdrawn.');
      setRefreshKey((k) => k + 1);
    } catch (err) {
      // 403/5xx are toasted by the api interceptor; 422 (status changed meanwhile) is not.
      if (err.response?.status === 422) {
        toast.error(err.response.data?.message || 'This application can no longer be withdrawn.');
        setRefreshKey((k) => k + 1);
      }
    } finally {
      setBusyId(null);
    }
  };

  const canWithdraw = hasPrv('applications.withdraw');
  const canTimeline = hasPrv('applications.timeline');

  // Returns null when the row has no action, so DataTable can drop an empty Actions column.
  const actions = (row) => {
    const showWithdraw = canWithdraw && WITHDRAWABLE.includes(row.status);
    if (!canTimeline && !showWithdraw) return null;
    return (
      <>
        {canTimeline && (
          <button type="button" onClick={() => setTimelineRow(row)} className="text-indigo-600 hover:underline">
            Timeline
          </button>
        )}
        {showWithdraw && (
          <button
            type="button"
            onClick={() => withdraw(row)}
            disabled={busyId === row.id}
            className="text-red-600 hover:underline disabled:opacity-50 disabled:no-underline"
          >
            {busyId === row.id ? 'Withdrawing…' : 'Withdraw'}
          </button>
        )}
      </>
    );
  };

  const columns = [
    { key: 'application_no', label: 'Application #' },
    { key: 'program', label: 'Program', render: (r) => r.program?.name ?? '—' },
    { key: 'admission_year', label: 'Year' },
    { key: 'status', label: 'Status',
      render: (r) => (
        <span className={`px-2.5 py-1 rounded-full text-xs font-medium capitalize ${STATUS_STYLES[r.status]}`}>
          {r.status.replace('_', ' ')}
        </span>
      )},
    { key: 'created_at', label: 'Submitted',
      render: (r) => new Date(r.created_at).toLocaleDateString() },
  ];

  return (
    <>
      <DataTable
        title="My Applications"
        endpoint="/applications/my"
        columns={columns}
        actions={canWithdraw || canTimeline ? actions : undefined}
        refreshKey={refreshKey}
        showIndex={false}
        headerActions={
          <Link to={`${PORTAL}/apply`} className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm font-medium hover:bg-indigo-700">
            + New Application
          </Link>
        }
      />
      {timelineRow && <TimelineModal row={timelineRow} onClose={() => setTimelineRow(null)} />}
    </>
  );
}

function TimelineModal({ row, onClose }) {
  // Close on Escape.
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="timeline-title"
        className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-gray-100">
          <div className="min-w-0">
            <h3 id="timeline-title" className="font-semibold text-gray-900">Application timeline</h3>
            <p className="text-sm text-gray-500 truncate">
              {row.application_no}{row.program?.name ? ` · ${row.program.name}` : ''}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close"
            className="shrink-0 w-8 h-8 rounded-lg text-gray-500 hover:bg-gray-100 hover:text-gray-700 text-xl leading-none">
            ×
          </button>
        </div>
        <div className="px-5 py-4 overflow-y-auto">
          <ApplicationTimeline applicationId={row.id} />
        </div>
      </div>
    </div>
  );
}