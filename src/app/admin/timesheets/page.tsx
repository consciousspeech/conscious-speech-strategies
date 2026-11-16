"use client";

/**
 * Timesheets.
 *
 * Staff see the timesheets they submitted themselves -- not the ones an
 * admin submitted on their behalf, which are the admin's to manage. Admins
 * see everyone's, which is also a plainer view of the same records than
 * Payments gives.
 *
 * Staff cannot change anything here. The only action open to them is asking
 * for a timesheet to be withdrawn, which raises a flag rather than doing
 * anything to the record.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";

interface TimesheetRow {
  id: string;
  user_id: string;
  submitted_by: string | null;
  period_start: string;
  period_end: string;
  status: string;
  total_hours: number;
  submitted_at: string | null;
  notes: string | null;
  withdrawal_requested_at: string | null;
  withdrawal_reason: string | null;
  profile: { name: string } | null;
}

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = iso.length <= 10 ? new Date(iso + "T00:00:00") : new Date(iso);
  return d.toLocaleDateString();
}

const STATUS_STYLES: Record<string, string> = {
  approved: "bg-emerald-100 text-emerald-700",
  rejected: "bg-red-100 text-red-700",
  submitted: "bg-sky-100 text-sky-700",
  draft: "bg-slate-100 text-slate-600",
};

export default function TimesheetsPage() {
  const supabase = createClient();
  const [rows, setRows] = useState<TimesheetRow[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [requestingId, setRequestingId] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    load();
  }, []);

  async function load() {
    setLoading(true);
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      setLoading(false);
      return;
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();
    const admin = profile?.role === "admin";
    setIsAdmin(admin);

    let query = supabase
      .from("timesheets")
      .select(
        "id, user_id, submitted_by, period_start, period_end, status, total_hours, submitted_at, notes, withdrawal_requested_at, withdrawal_reason, profile:profiles!user_id(name)"
      )
      .order("period_start", { ascending: false });

    if (!admin) {
      // Own, and only the ones this person submitted themselves. Row level
      // security already limits the rows to their own; this second filter is
      // what keeps an admin's on-behalf submissions out of their list.
      query = query.eq("user_id", user.id).eq("submitted_by", user.id);
    }

    const { data } = await query;
    setRows((data || []) as unknown as TimesheetRow[]);
    setLoading(false);
  }

  async function sendWithdrawalRequest(timesheetId: string) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/timesheets/request-withdrawal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timesheet_id: timesheetId, reason }),
      });
      const payload = await res.json();
      if (!res.ok) {
        setError(payload.error || "Could not send the request.");
        return;
      }
      setRequestingId(null);
      setReason("");
      setNotice("Your request has been sent to Rachel. The timesheet stays as it is until she looks at it.");
      await load();
    } catch {
      setError("Could not send the request.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-xl font-semibold text-slate-900 tracking-tight">Timesheets</h1>
        <p className="text-[13px] text-slate-400 mt-1">
          {isAdmin
            ? "Every submitted timesheet. Staff see only the ones they submitted themselves."
            : "The timesheets you have submitted. Open one to view or print it."}
        </p>
      </div>

      {notice && (
        <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-700 text-sm">
          {notice}
        </div>
      )}

      <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        {loading ? (
          <p className="px-5 py-10 text-center text-slate-400 text-sm">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="px-5 py-10 text-center text-slate-400 text-sm">
            {isAdmin
              ? "No timesheets have been submitted yet."
              : "You haven't submitted a timesheet yet. You can create one from the Hours page."}
          </p>
        ) : (
          <div className="divide-y divide-slate-100">
            {rows.map((ts) => (
              <div key={ts.id} className="px-5 py-4">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex-1 min-w-[200px]">
                    <p className="text-[13px] font-medium text-slate-900">
                      {formatDate(ts.period_start)} — {formatDate(ts.period_end)}
                    </p>
                    <p className="text-xs text-slate-400 mt-0.5">
                      {isAdmin && ts.profile?.name ? `${ts.profile.name} · ` : ""}
                      {Number(ts.total_hours).toFixed(2)} hours
                      {ts.submitted_at ? ` · submitted ${formatDate(ts.submitted_at)}` : ""}
                      {isAdmin && ts.submitted_by && ts.submitted_by !== ts.user_id
                        ? " · submitted on their behalf"
                        : ""}
                    </p>
                  </div>

                  <span
                    className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide ${
                      STATUS_STYLES[ts.status] || "bg-slate-100 text-slate-600"
                    }`}
                  >
                    {ts.status}
                  </span>

                  {ts.withdrawal_requested_at && (
                    <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide bg-amber-100 text-amber-700">
                      Withdrawal requested
                    </span>
                  )}

                  <Link
                    href={`/admin/timesheets/${ts.id}`}
                    className="text-[13px] text-teal-600 hover:text-teal-700 font-medium cursor-pointer"
                  >
                    View
                  </Link>

                  {!isAdmin && !ts.withdrawal_requested_at && (
                    <button
                      onClick={() => {
                        setRequestingId(requestingId === ts.id ? null : ts.id);
                        setReason("");
                        setError("");
                      }}
                      className="text-[13px] text-slate-400 hover:text-slate-600 font-medium cursor-pointer"
                    >
                      Request withdrawal
                    </button>
                  )}
                </div>

                {ts.notes && (
                  <p className="mt-2 text-xs text-slate-500">
                    <span className="font-medium text-slate-600">Note:</span> {ts.notes}
                  </p>
                )}

                {ts.withdrawal_requested_at && (
                  <p className="mt-2 text-xs text-amber-700">
                    <span className="font-medium">
                      Withdrawal requested {formatDate(ts.withdrawal_requested_at)}:
                    </span>{" "}
                    {ts.withdrawal_reason}
                  </p>
                )}

                {requestingId === ts.id && (
                  <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4">
                    <label className="block text-[13px] font-medium text-slate-700 mb-1.5">
                      Why should this be withdrawn?
                    </label>
                    <textarea
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      rows={2}
                      maxLength={500}
                      placeholder="e.g. I picked the wrong date range — it should end on the 14th."
                      className="w-full px-3.5 py-2.5 bg-white border border-slate-200 rounded-lg focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 outline-none transition-all text-sm text-slate-900 placeholder:text-slate-400"
                    />
                    <p className="text-[11px] text-slate-400 mt-1.5">
                      This sends Rachel a note. Nothing about the timesheet changes until she
                      decides.
                    </p>
                    {error && <p className="text-[12px] text-red-600 mt-1.5">{error}</p>}
                    <div className="flex gap-2 mt-3">
                      <button
                        disabled={busy || !reason.trim()}
                        onClick={() => sendWithdrawalRequest(ts.id)}
                        className="bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 rounded-lg text-[13px] font-medium transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        {busy ? "Sending…" : "Send request"}
                      </button>
                      <button
                        onClick={() => {
                          setRequestingId(null);
                          setError("");
                        }}
                        className="px-4 py-2 rounded-lg text-[13px] font-medium text-slate-500 hover:bg-slate-100 transition-colors cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
