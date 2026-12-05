import { useState, useEffect, useCallback } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import api from '../../api';
import { PORTAL } from '../../config/app';
import { useAuth } from '../../context/AuthContext';
import InstallmentPlan from '../../components/InstallmentPlan';
import SplitInstallments from './SplitInstallments';

const STATUS_STYLES = {
  unpaid: 'bg-amber-50 text-amber-700', paid: 'bg-green-50 text-green-700',
  overdue: 'bg-red-50 text-red-700', cancelled: 'bg-gray-100 text-gray-600',
};

// Styling + sign hint per line-item type.
const ITEM_TYPE_META = {
  fee:         { badge: 'bg-gray-100 text-gray-600',   label: 'Fee' },
  discount:    { badge: 'bg-green-50 text-green-700',  label: 'Discount' },
  late_fee:    { badge: 'bg-red-50 text-red-700',      label: 'Late Fee' },
  conditional: { badge: 'bg-indigo-50 text-indigo-700', label: 'Conditional' },
};

export default function ChallanDetail() {
  const { id } = useParams();
  const { hasPrv } = useAuth();
  const navigate = useNavigate();
  const [showSplit, setShowSplit] = useState(false);

  const [challan, setChallan] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showMarkPaid, setShowMarkPaid] = useState(false);
  const [slipFile, setSlipFile] = useState(null);
  const [rejectFor, setRejectFor] = useState(null);   // payment id being rejected
  const [rejectReason, setRejectReason] = useState('');
  const [payForm, setPayForm] = useState({ payment_method: 'cash', payment_reference: '', bank_name: '', paid_at: new Date().toISOString().slice(0, 10), notes: '' });

  // Add-item form state
  const [showAddItem, setShowAddItem] = useState(false);
  const [itemForm, setItemForm] = useState({ label: '', amount: '', type: 'fee' });
  // Inline edit of one line: { id, label, amount } or null.
  const [editing, setEditing] = useState(null);
  const [editErrors, setEditErrors] = useState({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get(`/challans/${id}`);
      setChallan(data);
    } catch { setChallan(null); }
    finally { setLoading(false); }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const downloadPdf = async () => {
    try {
      const res = await api.get(`/challans/${id}/pdf`, { responseType: 'arraybuffer' });
      const blob = new Blob([res.data], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `challan-${challan.challan_no}.pdf`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch { toast.error('Could not download PDF.'); }
  };

  const markPaid = async () => {
    setBusy(true);
    try {
      const fd = new FormData();
      Object.entries(payForm).forEach(([k, v]) => v && fd.append(k, v));
      if (slipFile) fd.append('slip', slipFile);

      await api.post(`/challans/${id}/mark-paid`, fd);
      toast.success('Payment recorded. Challan marked as paid.');
      setShowMarkPaid(false);
      setSlipFile(null);
      await load();
    } catch (err) {
      if (err.response?.status === 422) toast.error(err.response.data.message ?? 'Check the payment fields.');
    } finally { setBusy(false); }
  };

  const cancel = async () => {
    if (!window.confirm('Cancel this challan? This cannot be undone.')) return;
    setBusy(true);
    try {
      await api.post(`/challans/${id}/cancel`);
      toast.success('Challan cancelled.');
      await load();
    } finally { setBusy(false); }
  };

  const verifySlip = async (paymentId, approved) => {
    if (!approved && !rejectReason.trim()) { toast.error('Give the student a reason.'); return; }
    setBusy(true);
    try {
      const { data } = await api.post(`/payments/${paymentId}/verify-slip`, { approved, remarks: approved ? null : rejectReason.trim() });
      toast.success(data.message);
      setRejectFor(null); setRejectReason('');
      await load();
    } catch (err) {
      if (err.response?.status === 422) toast.error(err.response.data.message);
    } finally { setBusy(false); }
  };

  const downloadSlip = async (payment) => {
    try {
      const res = await api.get(`/payments/${payment.id}/slip`, { responseType: 'arraybuffer' });
      const type = res.headers['content-type'] || 'application/octet-stream';
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'application/pdf': 'pdf' }[type] || '';
      const blob = new Blob([res.data], { type });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `slip-${challan.challan_no}${ext ? '.' + ext : ''}`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch { toast.error('Could not download slip.'); }
  };

  // ── Line-item actions ───────────────────────────────────────────
  // Item calls return only the challan + items, so keep the student/program/payments already shown.
  const keepDetails = (fresh) => setChallan((c) => ({ ...c, items: fresh.items, total_amount: fresh.total_amount, status: fresh.status ?? c.status }));
  const addItem = async () => {
    if (!itemForm.label.trim()) { toast.error('Enter a label.'); return; }
    if (itemForm.amount === '' || isNaN(Number(itemForm.amount))) { toast.error('Enter a valid amount.'); return; }
    setBusy(true);
    try {
      const { data } = await api.post(`/challans/${id}/items`, {
        label: itemForm.label.trim(),
        amount: Number(itemForm.amount),
        type: itemForm.type,
      });
      keepDetails(data.challan);
      setItemForm({ label: '', amount: '', type: 'fee' });
      setShowAddItem(false);
      toast.success('Line-item added.');
    } catch (err) {
      toast.error(err.response?.data?.message ?? 'Could not add line-item.');
    } finally { setBusy(false); }
  };

  // Move a line up/down (PUT .../items/{id} with move; privilege challans.items.update).
  const moveItem = async (itemId, move) => {
    setBusy(true);
    try {
      const { data } = await api.put(`/challans/${id}/items/${itemId}`, { move });
      keepDetails(data.challan);
    } catch (err) {
      toast.error(err.response?.data?.message ?? 'Could not move the line.');
    } finally { setBusy(false); }
  };

  // Edit a line's label and amount in place (PUT .../items/{id}; privilege challans.items.update).
  const startEdit = (it) => { setEditing({ id: it.id, label: it.label, amount: String(Number(it.amount)) }); setEditErrors({}); };
  const cancelEdit = () => { setEditing(null); setEditErrors({}); };
  const saveEdit = async () => {
    const errs = {};
    if (!editing.label.trim()) errs.label = 'Enter a label.';
    if (editing.amount === '' || isNaN(Number(editing.amount))) errs.amount = 'Enter a valid amount.';
    if (Object.keys(errs).length) { setEditErrors(errs); return; }
    setBusy(true);
    try {
      const { data } = await api.put(`/challans/${id}/items/${editing.id}`, {
        label: editing.label.trim(),
        amount: Number(editing.amount),
      });
      keepDetails(data.challan);
      cancelEdit();
      toast.success('Line updated.');
    } catch (err) {
      if (err.response?.status === 422) {
        const e = err.response.data.errors;
        if (e) setEditErrors({ label: e.label?.[0], amount: e.amount?.[0] });
        else toast.error(err.response.data.message ?? 'Could not update the line.');
      }
    } finally { setBusy(false); }
  };

  const removeItem = async (itemId) => {
    if (!window.confirm('Remove this line-item?')) return;
    setBusy(true);
    try {
      const { data } = await api.delete(`/challans/${id}/items/${itemId}`);
      keepDetails(data.challan);
      toast.success('Line-item removed.');
    } catch (err) {
      toast.error(err.response?.data?.message ?? 'Could not remove line-item.');
    } finally { setBusy(false); }
  };

  if (loading) return <div className="py-20 text-center text-gray-400">Loading…</div>;
  if (!challan) return (
    <div className="py-20 text-center">
      <p className="text-gray-500 mb-4">Challan not found.</p>
      <Link to={`${PORTAL}/challans`} className="text-indigo-600 hover:underline">Back to challans</Link>
    </div>
  );

  const payable = ['unpaid', 'overdue'].includes(challan.status);
  const editable = payable; // items editable only while unpaid/overdue
  const canEditItems = hasPrv('challans.items.store');
  const inputCls = "w-full px-4 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500";

  // Prefer real line-items; fall back to fee_breakdown for any legacy challan
  // that has no items yet.
  const items = challan.items ?? [];
  const useItems = items.length > 0;

  // Split into installments: an unpaid challan that is not itself an installment, with no slip waiting.
  const canSplit = payable && hasPrv('challans.split') && !challan.parent_challan_id
    && (challan.max_installments ?? 0) >= 2
    && !(challan.payments ?? []).some((p) => p.slip_status === 'pending')
    && items.filter((i) => i.type !== 'late_fee').reduce((s, i) => s + Number(i.amount), 0) > 0;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <Link to={`${PORTAL}/challans`} className="text-sm text-gray-500 hover:underline">← Challans</Link>
          <h1 className="text-2xl font-bold text-gray-900 mt-1">{challan.challan_no}</h1>
          {challan.title && <p className="text-sm text-gray-500 mt-0.5">{challan.title}</p>}
        </div>
        <div className="flex items-center gap-3">
          {hasPrv('challans.pdf') && (
            <button onClick={downloadPdf} className="px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50">⬇ PDF</button>
          )}
          <span className={`px-3 py-1.5 rounded-full text-sm font-medium capitalize ${STATUS_STYLES[challan.status]}`}>{challan.status}</span>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white rounded-xl shadow-sm p-6">
          <h2 className="font-semibold text-gray-900 mb-4">Details</h2>
          <dl className="space-y-2 text-sm">
            <Row label="Student" value={challan.student?.name} />
            <Row label="CNIC" value={challan.student?.cnic_no} />
            <Row label="Application" value={challan.application?.application_no} />
            <Row label="Program" value={(challan.program ?? challan.application?.program)?.name} />
            {challan.semester_no != null && (
              <Row label={(challan.program ?? challan.application?.program)?.scheme === 'annual' ? 'Part' : 'Semester'} value={challan.semester_no} />
            )}
            <Row label="Type" value={challan.challan_type} />
            {challan.candidate_type && (
              <Row label="Candidate / Exam" value={[challan.candidate_type, challan.exam_type].map((v) => (v ? v[0].toUpperCase() + v.slice(1) : '')).join(' / ')} />
            )}
            {challan.installment_no != null && (
              <Row label="Installment" value={<span className="normal-case">{challan.installments_count ? `${challan.installment_no} of ${challan.installments_count}` : `#${challan.installment_no}`}</span>} />
            )}
            <Row label="Issue Date" value={new Date(challan.issue_date).toLocaleDateString()} />
            <Row label="Due Date" value={new Date(challan.due_date).toLocaleDateString()} />
          </dl>
        </div>

        <div className="bg-white rounded-xl shadow-sm p-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-semibold text-gray-900">Fee Breakdown</h2>
            {editable && canEditItems && !showAddItem && (
              <button onClick={() => setShowAddItem(true)} className="text-sm text-indigo-600 hover:underline">+ Add line</button>
            )}
          </div>

          <div className="space-y-2 text-sm">
            {useItems ? (
              items.map((it) => {
                const canMove = editable && hasPrv('challans.items.update') && it.type !== 'late_fee';
                const movable = items.filter((x) => x.type !== 'late_fee');
                const pos = movable.findIndex((x) => x.id === it.id);
                const meta = ITEM_TYPE_META[it.type] ?? ITEM_TYPE_META.fee;
                const amt = Number(it.amount);
                const negative = amt < 0;
                const canEdit = editable && hasPrv('challans.items.update') && it.type !== 'late_fee';

                if (editing?.id === it.id) {
                  const onKey = (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); saveEdit(); }
                    if (e.key === 'Escape') cancelEdit();
                  };
                  return (
                    <div key={it.id} className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-2 space-y-2">
                      <div className="flex flex-col sm:flex-row gap-2">
                        <div className="flex-1 min-w-0">
                          <input autoFocus aria-label="Label" value={editing.label} onKeyDown={onKey} maxLength={255}
                            onChange={(e) => { setEditing({ ...editing, label: e.target.value }); setEditErrors((x) => ({ ...x, label: undefined })); }}
                            className={`w-full px-3 py-1.5 border rounded-lg text-sm focus:outline-none focus:ring-2 ${editErrors.label ? 'border-red-400 focus:ring-red-400' : 'border-gray-300 focus:ring-indigo-500'}`} />
                          {editErrors.label && <p className="text-xs text-red-600 mt-1">{editErrors.label}</p>}
                        </div>
                        <div className="sm:w-32">
                          <input type="number" step="0.01" aria-label="Amount" value={editing.amount} onKeyDown={onKey}
                            onChange={(e) => { setEditing({ ...editing, amount: e.target.value }); setEditErrors((x) => ({ ...x, amount: undefined })); }}
                            className={`w-full px-3 py-1.5 border rounded-lg text-sm text-right focus:outline-none focus:ring-2 ${editErrors.amount ? 'border-red-400 focus:ring-red-400' : 'border-gray-300 focus:ring-indigo-500'}`} />
                          {editErrors.amount && <p className="text-xs text-red-600 mt-1">{editErrors.amount}</p>}
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-gray-500">
                          {it.type === 'discount' ? 'Discounts are negative, e.g. -1000.' : 'Enter to save, Esc to cancel.'}
                        </span>
                        <span className="flex gap-2">
                          <button type="button" onClick={saveEdit} disabled={busy}
                            className="px-3 py-1 bg-indigo-600 text-white rounded-lg text-xs font-medium hover:bg-indigo-700 disabled:opacity-50">
                            {busy ? 'Saving…' : 'Save'}
                          </button>
                          <button type="button" onClick={cancelEdit} disabled={busy}
                            className="px-3 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">Cancel</button>
                        </span>
                      </div>
                    </div>
                  );
                }

                return (
                  <div key={it.id} className="flex justify-between items-center group">
                    <span className="flex items-center gap-2">
                      {canMove && (
                        <span className="flex flex-col leading-none">
                          <button type="button" onClick={() => moveItem(it.id, 'up')} disabled={busy || pos === 0}
                            className="text-[10px] text-gray-400 hover:text-gray-900 disabled:opacity-30" aria-label="Move up" title="Move up">▲</button>
                          <button type="button" onClick={() => moveItem(it.id, 'down')} disabled={busy || pos === movable.length - 1}
                            className="text-[10px] text-gray-400 hover:text-gray-900 disabled:opacity-30" aria-label="Move down" title="Move down">▼</button>
                        </span>
                      )}
                      <span className="text-gray-700">{it.label}</span>
                      {it.type !== 'fee' && (
                        <span className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${meta.badge}`}>{meta.label}</span>
                      )}
                    </span>
                    <span className="flex items-center gap-3">
                      <span className={negative ? 'text-green-700' : 'text-gray-900'}>
                        {negative ? '– ' : ''}Rs. {Math.abs(amt).toLocaleString()}
                      </span>
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => startEdit(it)}
                          disabled={busy || !!editing}
                          className="text-xs text-indigo-600 hover:underline sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition disabled:opacity-30"
                          title="Edit line"
                        >Edit</button>
                      )}
                      {editable && hasPrv('challans.items.destroy') && (
                        <button
                          onClick={() => removeItem(it.id)}
                          disabled={busy || !!editing}
                          className="text-gray-300 hover:text-red-600 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition"
                          title="Remove line"
                          aria-label="Remove line"
                        >✕</button>
                      )}
                    </span>
                  </div>
                );
              })
            ) : (
              // Legacy fallback: fee_breakdown snapshot
              (challan.fee_breakdown ?? []).map((f, i) => (
                <div key={i} className="flex justify-between">
                  <span className="text-gray-600">{f.label}</span>
                  <span className="text-gray-900">Rs. {Number(f.amount).toLocaleString()}</span>
                </div>
              ))
            )}

            <div className="flex justify-between border-t pt-2 font-semibold">
              <span>Total</span>
              <span>Rs. {Number(challan.total_amount).toLocaleString()}</span>
            </div>
          </div>

          {/* Add line-item form */}
          {editable && canEditItems && showAddItem && (
            <div className="mt-4 pt-4 border-t space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text" placeholder="Label (e.g. Merit Discount)"
                  value={itemForm.label}
                  onChange={(e) => setItemForm({ ...itemForm, label: e.target.value })}
                  className={inputCls}
                />
                <input
                  type="number" placeholder="Amount"
                  value={itemForm.amount}
                  onChange={(e) => setItemForm({ ...itemForm, amount: e.target.value })}
                  className={inputCls}
                />
              </div>
              <select
                value={itemForm.type}
                onChange={(e) => {
                  const type = e.target.value;
                  // Convenience: discounts are negative. Flip sign hint if user
                  // picks discount and typed a positive number.
                  setItemForm((f) => ({ ...f, type }));
                }}
                className={inputCls}
              >
                <option value="fee">Fee (positive)</option>
                <option value="discount">Discount (enter negative, e.g. -1000)</option>
                <option value="late_fee">Late Fee (positive)</option>
                <option value="conditional">Conditional Fee (positive)</option>
              </select>
              <p className="text-xs text-gray-400">Tip: for a discount, enter a negative amount like <code>-1000</code>.</p>
              <div className="flex gap-3">
                <button disabled={busy} onClick={addItem} className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm font-medium hover:bg-indigo-700 disabled:opacity-50">Add</button>
                <button onClick={() => { setShowAddItem(false); setItemForm({ label: '', amount: '', type: 'fee' }); }} className="px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50">Cancel</button>
              </div>
            </div>
          )}
        </div>
      </div>

      <InstallmentPlan challan={challan} linkTo={(cid) => `${PORTAL}/challans/${cid}`} />

      {/* Payments */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <h2 className="font-semibold text-gray-900 mb-4">Payments</h2>
        {challan.payments?.length ? (
          <div className="space-y-3">
            {challan.payments.map((p) => (
              <div key={p.id} className="border border-gray-200 rounded-lg px-4 py-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="font-medium text-gray-900 capitalize">
                    {p.payment_method.replace('_', ' ')} · Rs. {Number(p.amount_paid).toLocaleString()}
                  </div>
                  <div className="text-xs text-gray-500">
                    Paid {new Date(p.paid_at).toLocaleDateString()}
                    {p.recorded_by ? ' · recorded by admin' : ''}
                    {p.bank_name ? ` · ${p.bank_name}` : ''}{p.payment_reference ? ` · Ref ${p.payment_reference}` : ''}
                  </div>
                  {p.slip_status === 'rejected' && p.slip_remarks && (
                    <div className="text-xs text-red-600 mt-0.5">Rejected: “{p.slip_remarks}”</div>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  {p.slip_status && (
                    <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                      { pending: 'bg-amber-50 text-amber-700', approved: 'bg-green-50 text-green-700', rejected: 'bg-red-50 text-red-700' }[p.slip_status] ?? 'bg-gray-100 text-gray-600'
                    }`}>{{ pending: 'Awaiting review', approved: 'Approved', rejected: 'Rejected' }[p.slip_status] ?? p.slip_status}</span>
                  )}
                  {p.has_slip && hasPrv('payments.slip') && (
                    <button onClick={() => downloadSlip(p)} className="text-indigo-600 hover:underline">Slip</button>
                  )}
                  {!p.slip_verified && hasPrv('payments.verify-slip') && rejectFor !== p.id && (
                    <>
                      <button disabled={busy} onClick={() => verifySlip(p.id, true)} className="text-green-600 hover:underline">Approve</button>
                      <button disabled={busy} onClick={() => { setRejectFor(p.id); setRejectReason(''); }} className="text-red-600 hover:underline">Reject</button>
                    </>
                  )}
                </div>
              </div>
              {rejectFor === p.id && (
                <div className="mt-3 flex flex-col sm:flex-row gap-2">
                  <input autoFocus value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} maxLength={500}
                    placeholder="Reason for the student, e.g. Slip is not clear"
                    className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-400" />
                  <button disabled={busy || !rejectReason.trim()} onClick={() => verifySlip(p.id, false)}
                    className="px-4 py-2 bg-red-600 text-white rounded-lg text-sm font-medium hover:bg-red-700 disabled:opacity-50">Reject slip</button>
                  <button disabled={busy} onClick={() => setRejectFor(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50">Cancel</button>
                </div>
              )}
              </div>
            ))}
          </div>
        ) : <p className="text-sm text-gray-400">No payments yet.</p>}
      </div>

      {showSplit && (
        <SplitInstallments challan={challan} onClose={() => setShowSplit(false)}
          onDone={(parts) => { setShowSplit(false); if (parts[0]) navigate(`${PORTAL}/challans/${parts[0].id}`); else load(); }} />
      )}

      {/* Actions */}
      {payable && (
        <div className="bg-white rounded-xl shadow-sm p-6 space-y-4">
          <h2 className="font-semibold text-gray-900">Actions</h2>
          {!showMarkPaid ? (
            <div className="flex gap-3">
              {hasPrv('challans.mark-paid') && (
                <button onClick={() => setShowMarkPaid(true)} className="px-4 py-2 bg-green-600 text-white rounded-lg text-sm font-medium hover:bg-green-700">Mark as Paid</button>
              )}
              {canSplit && (
                <button onClick={() => setShowSplit(true)} className="px-4 py-2 border border-indigo-200 text-indigo-700 bg-indigo-50 rounded-lg text-sm font-medium hover:bg-indigo-100">Split into installments</button>
              )}
              {hasPrv('challans.cancel') && (
                <button disabled={busy} onClick={cancel} className="px-4 py-2 bg-red-600 text-white rounded-lg text-sm font-medium hover:bg-red-700 disabled:opacity-50">Cancel Challan</button>
              )}
            </div>
          ) : (
            <div className="space-y-3 max-w-md">
              <select value={payForm.payment_method} onChange={(e) => setPayForm({ ...payForm, payment_method: e.target.value })} className={inputCls}>
                <option value="cash">Cash</option>
                <option value="bank_transfer">Bank Transfer</option>
                <option value="online">Online</option>
              </select>
              <input type="date" value={payForm.paid_at} onChange={(e) => setPayForm({ ...payForm, paid_at: e.target.value })} className={inputCls} />
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Payment proof (optional)</label>
                <input
                    type="file"
                    accept=".jpg,.jpeg,.png,.pdf"
                    onChange={(e) => setSlipFile(e.target.files[0] ?? null)}
                    className="text-sm"
                />
              </div>
              <input type="text" placeholder="Reference (optional)" value={payForm.payment_reference} onChange={(e) => setPayForm({ ...payForm, payment_reference: e.target.value })} className={inputCls} />
              <div className="flex gap-3">
                <button disabled={busy} onClick={markPaid} className="px-4 py-2 bg-green-600 text-white rounded-lg text-sm font-medium hover:bg-green-700 disabled:opacity-50">Confirm Payment</button>
                <button onClick={() => setShowMarkPaid(false)} className="px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50">Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Row({ label, value }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-gray-500">{label}</dt>
      <dd className="text-gray-900 text-right capitalize">{value || '—'}</dd>
    </div>
  );
}
