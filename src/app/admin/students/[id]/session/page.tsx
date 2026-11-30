"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useParams, useRouter } from "next/navigation";
import type { Goal } from "@/lib/supabase/types";
import {
  describeExisting,
  matchingSlot,
  type ExistingSession,
} from "@/lib/session-duplicates";

// Default pull-out room per school. Matched case-insensitively by substring so
// name variations (e.g. "SLAM Tampa Elem" vs "SLAM Tampa Elementary") still hit.
function getDefaultPullOutRoom(schoolName: string | null | undefined): string | null {
  if (!schoolName) return null;
  const s = schoolName.toLowerCase();
  if (s.includes("slam") && s.includes("tampa")) return "Room 217";
  if (s.includes("waterset")) return "Room 134";
  return null;
}

export default function NewSessionPage() {
  const supabase = createClient();
  const router = useRouter();
  const { id: studentId } = useParams<{ id: string }>();
  const [studentName, setStudentName] = useState("");
  const [schoolName, setSchoolName] = useState<string | null>(null);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [date, setDate] = useState(new Date().toISOString().split("T")[0]);
  const [notes, setNotes] = useState("");
  const [goalData, setGoalData] = useState<Record<string, Array<{ correct: string; total: string; notes: string; target: string }>>>({});
  const [saving, setSaving] = useState(false);
  // "occurred" is derived: the "attendance" radio drives both `occurred` and
  // `no_show_type`. `no_show_reason` holds the activity name for
  // school_activity, or optional extra context for the other reasons.
  type Attendance = "occurred" | "student_absent" | "school_activity" | "school_closure";
  const [attendance, setAttendance] = useState<Attendance>("occurred");
  const [noShowReason, setNoShowReason] = useState("");
  const occurred = attendance === "occurred";
  const [serviceTime, setServiceTime] = useState("");
  const [serviceType, setServiceType] = useState<"pull_out" | "push_in" | "consult">("pull_out");
  const [pushInNotes, setPushInNotes] = useState("");
  const [isMakeup, setIsMakeup] = useState(false);
  // Sessions already logged for this student on the chosen date.
  const [existingOnDate, setExistingOnDate] = useState<ExistingSession[]>([]);

  // Hydrate last-used service time / type from localStorage so re-entry is fast
  useEffect(() => {
    try {
      const raw = localStorage.getItem("lastSessionServiceInfo");
      if (raw) {
        const parsed = JSON.parse(raw) as { time?: string; type?: "pull_out" | "push_in" };
        if (parsed.time) setServiceTime(parsed.time);
        if (parsed.type === "pull_out" || parsed.type === "push_in") setServiceType(parsed.type);
      }
    } catch {
      // ignore malformed storage
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [studentId]);

  // Re-checked whenever the date changes, so the warning is in front of the
  // user while they fill the form rather than only at the end.
  useEffect(() => {
    let cancelled = false;
    if (!date) {
      setExistingOnDate([]);
      return;
    }
    supabase
      .from("sessions")
      .select("id, service_time, occurred, no_show_type, created_at, entered_by_profile:profiles!entered_by(name), session_goals(id)")
      .eq("student_id", studentId)
      .eq("date", date)
      .order("created_at")
      .then(({ data }) => {
        if (cancelled) return;
        setExistingOnDate(
          ((data || []) as unknown as Array<{
            id: string;
            service_time: string | null;
            occurred: boolean;
            no_show_type: string | null;
            created_at: string;
            entered_by_profile: { name: string } | null;
            session_goals: unknown[] | null;
          }>).map((r) => ({
            id: r.id,
            service_time: r.service_time,
            occurred: r.occurred,
            no_show_type: r.no_show_type,
            created_at: r.created_at,
            enteredByName: r.entered_by_profile?.name ?? null,
            goalCount: (r.session_goals || []).length,
          }))
        );
      });
    return () => {
      cancelled = true;
    };
  }, [studentId, date]);

  async function loadData() {
    const [{ data: student }, { data: goalsData }] = await Promise.all([
      supabase.from("students").select("name, school:schools(name)").eq("id", studentId).single(),
      supabase.from("goals").select("*").eq("student_id", studentId).eq("archived", false).order("goal_number"),
    ]);
    if (student) {
      setStudentName(student.name);
      const sc = (student as unknown as { school?: { name?: string } }).school;
      setSchoolName(sc?.name ?? null);
    }
    if (goalsData) {
      setGoals(goalsData);
      const initial: Record<string, Array<{ correct: string; total: string; notes: string; target: string }>> = {};
      goalsData.forEach((g) => {
        initial[g.id] = [{ correct: "", total: "", notes: "", target: "" }];
      });
      setGoalData(initial);
    }
  }

  function updateGoalEntry(goalId: string, index: number, field: "correct" | "total" | "notes" | "target", value: string) {
    setGoalData((prev) => {
      const entries = [...(prev[goalId] || [])];
      entries[index] = { ...entries[index], [field]: value };
      return { ...prev, [goalId]: entries };
    });
  }

  function addVariant(goalId: string) {
    setGoalData((prev) => ({
      ...prev,
      [goalId]: [...(prev[goalId] || []), { correct: "", total: "", notes: "", target: "" }],
    }));
  }

  function removeVariant(goalId: string, index: number) {
    setGoalData((prev) => {
      const entries = (prev[goalId] || []).filter((_, i) => i !== index);
      return { ...prev, [goalId]: entries };
    });
  }

  function getEntryPercentage(entry: { correct: string; total: string }): string {
    const correct = parseInt(entry.correct) || 0;
    const total = parseInt(entry.total) || 0;
    if (total === 0) return "\u2014";
    return `${Math.round((correct / total) * 100)}%`;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    // For school activity, the activity name is required. Other no-show
    // types don't require additional text.
    if (attendance === "school_activity" && !noShowReason.trim()) {
      alert("Please enter what kind of school activity (field trip, assembly, etc.).");
      return;
    }

    // Required for sessions that happened — `required` on the textarea catches
    // an empty field, this also catches whitespace-only. Sessions that didn't
    // occur have nothing to record, so they're exempt.
    if (occurred && !notes.trim()) {
      alert("Please record the materials used and how the session went.");
      return;
    }

    // A second session on the same day is normal -- a student can be seen
    // twice, and a make-up often sits beside the session it replaces -- so
    // only an already-logged session in the SAME slot asks for confirmation.
    const clashes = matchingSlot(existingOnDate, serviceTime);
    if (clashes.length > 0) {
      const lines = clashes.map((c) => `  \u2022 ${describeExisting(c)}${c.enteredByName ? `, entered by ${c.enteredByName}` : ""}`);
      const ok = confirm(
        `${studentName} already has a session logged for this date and time:\n\n${lines.join("\n")}\n\n` +
          "Logging this one will create a second session for that slot, and the day will count double on the minutes totals.\n\n" +
          "Save it anyway?"
      );
      if (!ok) return;
    }

    setSaving(true);

    const { data: { user } } = await supabase.auth.getUser();

    // For push-in, capture the teacher/room the user typed. For pull-out,
    // auto-fill the default room based on school (if we have one mapped).
    const effectivePushInNotes =
      serviceType === "push_in" || serviceType === "consult"
        ? pushInNotes.trim() || null
        : getDefaultPullOutRoom(schoolName);

    const { data: session, error } = await supabase
      .from("sessions")
      .insert({
        student_id: studentId,
        date,
        entered_by: user?.id,
        notes: notes.trim() || null,
        occurred,
        no_show_type: occurred ? null : attendance,
        no_show_reason: occurred ? null : (noShowReason.trim() || null),
        service_time: serviceTime.trim() || null,
        service_type: serviceType,
        push_in_notes: effectivePushInNotes,
        is_makeup: isMakeup,
      })
      .select()
      .single();

    if (error || !session) {
      alert("Error creating session: " + (error?.message || "Unknown error"));
      setSaving(false);
      return;
    }

    // Remember service time + type for the next session entry
    try {
      localStorage.setItem(
        "lastSessionServiceInfo",
        JSON.stringify({
          time: serviceTime.trim(),
          // A consult is a one-off, so it is never carried into the next
          // entry -- otherwise the form would quietly default to consult and
          // the following session would log no minutes at all.
          type: serviceType === "consult" ? "pull_out" : serviceType,
        })
      );
    } catch {
      // ignore storage errors
    }

    if (occurred) {
      // Insert session goals — flatten all variant entries. Keep entries
      // that have anecdotal notes or a named target even when no trials
      // were counted (sometimes a goal is worked on qualitatively).
      const sessionGoals = goals
        .flatMap((g) => {
          const entries = goalData[g.id] || [];
          return entries.map((d) => {
            const correct = parseInt(d.correct) || 0;
            const total = parseInt(d.total) || 0;
            const hasNotes = d.notes.trim().length > 0;
            const hasTarget = d.target.trim().length > 0;
            if (total === 0 && correct === 0 && !hasNotes && !hasTarget) return null;
            return {
              session_id: session.id,
              goal_id: g.id,
              correct_count: correct,
              total_count: total,
              notes: d.notes.trim() || null,
              target: d.target.trim() || null,
            };
          });
        })
        .filter(Boolean);

      if (sessionGoals.length > 0) {
        await supabase.from("session_goals").insert(sessionGoals);
      }
    } else {
      // Fire-and-forget email notification to Rachel
      const { data: enteredByProfile } = await supabase
        .from("profiles")
        .select("name")
        .eq("id", user?.id ?? "")
        .single();
      const typeLabel =
        attendance === "student_absent" ? "Student absent" :
        attendance === "school_activity" ? "School activity" :
        attendance === "school_closure" ? "School closure" : "No-show";
      fetch("/api/session-no-show", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studentName,
          schoolName,
          sessionDate: date,
          reason: noShowReason.trim() ? `${typeLabel} — ${noShowReason.trim()}` : typeLabel,
          enteredByName: enteredByProfile?.name || "Unknown",
        }),
      }).catch((err) => console.error("No-show email notify failed:", err));
    }

    router.push(`/admin/students/${studentId}`);
  }

  const inputClass = "w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 focus:bg-white outline-none transition-all text-sm text-slate-900 placeholder:text-slate-400";

  return (
    <div className="max-w-2xl">
      <div className="mb-6">
        <p className="text-[13px] text-slate-400">
          <a href={`/admin/students/${studentId}`} className="hover:text-slate-600 transition-colors cursor-pointer">
            {studentName}
          </a>{" "}
          / New Session
        </p>
        <h1 className="text-xl font-semibold text-slate-900 tracking-tight mt-1">Log Session</h1>
      </div>

      <form onSubmit={handleSubmit} className="space-y-6">
        {existingOnDate.length > 0 && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-5 py-4">
            <div className="flex items-start gap-3">
              <svg className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" strokeWidth={1.8} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" />
              </svg>
              <div className="flex-1">
                <p className="text-[13px] font-semibold text-amber-900">
                  {studentName} already has {existingOnDate.length === 1 ? "a session" : `${existingOnDate.length} sessions`} logged for{" "}
                  {new Date(date + "T00:00:00").toLocaleDateString(undefined, {
                    weekday: "long",
                    month: "short",
                    day: "numeric",
                  })}
                </p>
                <ul className="mt-2 space-y-1">
                  {existingOnDate.map((sess) => (
                    <li key={sess.id} className="text-[13px] text-amber-800">
                      {describeExisting(sess)}
                      {sess.enteredByName && (
                        <span className="text-amber-700/80"> — entered by {sess.enteredByName}</span>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-[12px] text-amber-700">
                  Carry on if this is a second session that day. If you meant to add data to the
                  one above,{" "}
                  <a href={`/admin/students/${studentId}`} className="font-semibold underline underline-offset-2 hover:text-amber-900">
                    open it and edit it
                  </a>{" "}
                  instead, so the day isn&apos;t counted twice.
                </p>
              </div>
            </div>
          </div>
        )}
        <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm p-6 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Session Date</label>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required className={inputClass} />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Time</label>
              <input
                type="text"
                value={serviceTime}
                onChange={(e) => setServiceTime(e.target.value)}
                placeholder="e.g. 9:00–9:30 AM"
                className={inputClass}
              />
              <p className="text-[11px] text-slate-400 mt-1">Saved for your next entry so you don&apos;t have to retype the same time.</p>
            </div>
          </div>
          {occurred && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Service Type</label>
                  <select
                    value={serviceType}
                    onChange={(e) => setServiceType(e.target.value as "pull_out" | "push_in" | "consult")}
                    className={`${inputClass} cursor-pointer`}
                  >
                    <option value="pull_out">Pull-out</option>
                    <option value="push_in">Push-in</option>
                    <option value="consult">Consult (teacher contact)</option>
                  </select>
                </div>
                {(serviceType === "push_in" || serviceType === "consult") && (
                  <div>
                    <label className="block text-[13px] font-medium text-slate-700 mb-1.5">
                      {serviceType === "consult" ? "Who you spoke with" : "Teacher name / room number"}
                    </label>
                    <input
                      type="text"
                      value={pushInNotes}
                      onChange={(e) => setPushInNotes(e.target.value)}
                      placeholder={serviceType === "consult" ? "e.g. Ms. Rivera" : "e.g. Ms. Rivera — Room 214"}
                      className={inputClass}
                    />
                  </div>
                )}
              </div>
              {serviceType === "pull_out" && getDefaultPullOutRoom(schoolName) && (
                <p className="text-[12px] text-teal-700 bg-teal-50 border border-teal-100 rounded-lg px-3 py-2">
                  📍 <span className="font-medium">{getDefaultPullOutRoom(schoolName)}</span> will be recorded for this pull-out session at {schoolName}.
                </p>
              )}
              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isMakeup}
                  onChange={(e) => setIsMakeup(e.target.checked)}
                  className="w-4 h-4 cursor-pointer accent-teal-600 rounded"
                />
                <span className="text-[13px] text-slate-700">Make-up session</span>
              </label>
            </>
          )}
          <div>
            <p className="text-[13px] font-medium text-slate-700 mb-2">Attendance</p>
            <div className="space-y-1.5">
              {([
                { value: "occurred", label: "Session occurred" },
                { value: "student_absent", label: "Student absent" },
                { value: "school_activity", label: "School activity" },
                { value: "school_closure", label: "School closure" },
              ] as { value: Attendance; label: string }[]).map((opt) => (
                <label key={opt.value} className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="radio"
                    name="attendance"
                    value={opt.value}
                    checked={attendance === opt.value}
                    onChange={() => setAttendance(opt.value)}
                    className="w-4 h-4 cursor-pointer accent-teal-600"
                  />
                  <span className="text-[13px] text-slate-700">{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
          {attendance === "school_activity" && (
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">
                What kind of school activity? <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={noShowReason}
                onChange={(e) => setNoShowReason(e.target.value)}
                required
                placeholder="e.g. Field trip, assembly, testing"
                className={inputClass}
              />
              <p className="text-[12px] text-amber-700 mt-1.5">
                Rachel will be emailed when you save this entry.
              </p>
            </div>
          )}
          {(attendance === "student_absent" || attendance === "school_closure") && (
            <p className="text-[12px] text-amber-700">
              Rachel will be emailed when you save this entry.
            </p>
          )}
          {occurred && (
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">
                Materials Used / Session Notes <span className="text-red-500">*</span>
              </label>
              <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} required
                placeholder="Materials used and how the session went..." className={inputClass} />
            </div>
          )}
        </div>

        {/* Goal Data Entry — only show when the session occurred */}
        {occurred && (
        <>
        <div className="space-y-4">
          {goals.map((goal) => {
            const entries = goalData[goal.id] || [];
            const hasMultiple = entries.length > 1;
            return (
              <div key={goal.id} className="bg-white rounded-xl border border-slate-200/60 shadow-sm p-6">
                <div className="mb-4">
                  <p className="font-medium text-slate-900 text-[14px]">Goal {goal.goal_number}</p>
                  <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">{goal.description}</p>
                </div>

                <div className="space-y-4">
                  {entries.map((entry, idx) => (
                    <div key={idx} className={hasMultiple ? "bg-slate-50 rounded-lg p-4 border border-slate-100" : ""}>
                      <div className="flex items-center justify-between mb-3">
                        {hasMultiple ? (
                          <input
                            value={entry.target}
                            onChange={(e) => updateGoalEntry(goal.id, idx, "target", e.target.value)}
                            placeholder="Variant name (e.g., /R, /R blend)"
                            className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-md focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 outline-none transition-all text-xs text-slate-900 placeholder:text-slate-400 w-56"
                          />
                        ) : (
                          <span />
                        )}
                        <div className="flex items-center gap-2">
                          <span className={`text-lg font-bold tabular-nums ${getEntryPercentage(entry) !== "\u2014" ? "text-teal-600" : "text-slate-300"}`}>
                            {getEntryPercentage(entry)}
                          </span>
                          {hasMultiple && (
                            <button type="button" onClick={() => removeVariant(goal.id, idx)}
                              className="text-slate-400 hover:text-red-500 transition-colors ml-1 cursor-pointer" title="Remove variant">
                              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs text-slate-500 mb-1">Correct (+)</label>
                          <input type="number" min="0" value={entry.correct}
                            onChange={(e) => updateGoalEntry(goal.id, idx, "correct", e.target.value)}
                            placeholder="0" className={inputClass} />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-500 mb-1">Total Trials</label>
                          <input type="number" min="0" value={entry.total}
                            onChange={(e) => updateGoalEntry(goal.id, idx, "total", e.target.value)}
                            placeholder="0" className={inputClass} />
                        </div>
                      </div>

                      <div className="mt-3">
                        <input value={entry.notes}
                          onChange={(e) => updateGoalEntry(goal.id, idx, "notes", e.target.value)}
                          placeholder="Notes for this goal..."
                          className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 focus:bg-white outline-none transition-all text-xs text-slate-900 placeholder:text-slate-400" />
                      </div>
                    </div>
                  ))}
                </div>

                <button type="button" onClick={() => addVariant(goal.id)}
                  className="mt-3 text-xs text-teal-600 hover:text-teal-700 font-medium transition-colors cursor-pointer">
                  + Add Variant
                </button>
              </div>
            );
          })}
        </div>

        {goals.length === 0 && (
          <p className="text-center text-slate-400 text-sm py-10">
            No goals defined for this student.{" "}
            <a href={`/admin/students/${studentId}/edit`} className="text-teal-600 hover:text-teal-700 cursor-pointer">
              Add goals first.
            </a>
          </p>
        )}
        </>
        )}

        <div className="flex gap-3">
          <button type="submit" disabled={saving}
            className="bg-teal-600 hover:bg-teal-700 text-white px-6 py-2.5 rounded-lg font-medium text-[13px] transition-colors disabled:opacity-50 cursor-pointer">
            {saving ? "Saving..." : "Save Session"}
          </button>
          <button type="button" onClick={() => router.back()}
            className="px-6 py-2.5 rounded-lg font-medium text-[13px] text-slate-500 hover:bg-slate-100 transition-colors cursor-pointer">
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
