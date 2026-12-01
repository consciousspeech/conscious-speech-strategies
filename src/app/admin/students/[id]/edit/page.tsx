"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useParams, useRouter } from "next/navigation";
import type { School, Goal } from "@/lib/supabase/types";
import { getWeeklyRequirement } from "@/lib/service-minutes";
import { allowedSchoolIds } from "@/lib/staff-schools";

/** Blank clears the override (back to reading the IEP text); junk is ignored. */
function parseOverrideMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = parseInt(trimmed, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export default function EditStudentPage() {
  const supabase = createClient();
  const router = useRouter();
  const { id: studentId } = useParams<{ id: string }>();
  const [schools, setSchools] = useState<School[]>([]);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [form, setForm] = useState({
    name: "", school_id: "", student_number: "", date_of_birth: "", grade: "",
    teacher: "", eligibility: "", iep_re_eval_date: "",
    parent_phone: "", parent_phone_2: "", parent_email: "", notes: "",
    required_minutes_per_week: "",
    iep_service_minutes: "",
  });
  // Service-minutes text, read-only here — shown so the weekly-minutes override
  // can be compared against what the records actually say. The current IEP's
  // value wins over the student record, matching the weekly report.
  const [serviceMinutesText, setServiceMinutesText] = useState<string | null>(null);
  // Row id of the student's current IEP, so a save updates that exact record
  // instead of creating a second one.
  const [currentIepId, setCurrentIepId] = useState<string | null>(null);
  // Archiving a student stays with admins, so the button is hidden rather
  // than offered and then refused by the database.
  const [isAdmin, setIsAdmin] = useState(false);
  const [existingGoals, setExistingGoals] = useState<Goal[]>([]);
  const [newGoals, setNewGoals] = useState<{ description: string }[]>([]);

  useEffect(() => {
    loadData();
  }, [studentId]);

  async function loadData() {
    const [{ data: student }, { data: goalsData }, { data: schoolsData }, { data: iepMeta }] = await Promise.all([
      supabase.from("students").select("*").eq("id", studentId).single(),
      supabase.from("goals").select("*").eq("student_id", studentId).eq("archived", false).is("iep_year", null).order("goal_number"),
      supabase.from("schools").select("*").eq("archived", false).order("name"),
      // Not maybeSingle(): a student with two "current" IEP rows would make
      // that error out and silently look like no IEP at all. Take the oldest,
      // which is the one the rest of the app settles on.
      supabase
        .from("student_ieps")
        .select("id, service_minutes")
        .eq("student_id", studentId)
        .is("iep_year", null)
        .order("created_at", { ascending: true })
        .limit(1),
    ]);
    const currentIep = (iepMeta || [])[0] ?? null;
    setCurrentIepId(currentIep?.id ?? null);
    if (student) {
      setForm({
        name: student.name,
        school_id: student.school_id,
        student_number: student.student_number || "",
        date_of_birth: student.date_of_birth || "",
        grade: student.grade || "",
        teacher: student.teacher || "",
        eligibility: student.eligibility || "",
        iep_re_eval_date: student.iep_re_eval_date || "",
        parent_phone: student.parent_phone || "",
        parent_phone_2: student.parent_phone_2 || "",
        parent_email: student.parent_email || "",
        notes: student.notes || "",
        required_minutes_per_week:
          student.required_minutes_per_week != null ? String(student.required_minutes_per_week) : "",
        iep_service_minutes: currentIep?.service_minutes ?? "",
      });
      setServiceMinutesText(student.service_minutes ?? null);
    }
    if (goalsData) setExistingGoals(goalsData);
    const { data: { user } } = await supabase.auth.getUser();
    let admin = false;
    if (user) {
      const { data: profile } = await supabase
        .from("profiles").select("role").eq("id", user.id).single();
      admin = profile?.role === "admin";
      setIsAdmin(admin);
    }
    if (schoolsData) {
      // Staff can only move a student between their own schools; offering
      // the rest would fail at save.
      const allowed = user ? await allowedSchoolIds(supabase, user.id, admin) : null;
      setSchools(schoolsData.filter((sc) => !allowed || allowed.includes(sc.id)));
    }
  }

  function updateExistingGoal(id: string, desc: string) {
    setExistingGoals((prev) => prev.map((g) => (g.id === id ? { ...g, description: desc } : g)));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);

    await supabase.from("students").update({
      name: form.name,
      school_id: form.school_id,
      student_number: form.student_number || null,
      date_of_birth: form.date_of_birth || null,
      grade: form.grade || null,
      teacher: form.teacher || null,
      eligibility: form.eligibility || null,
      iep_re_eval_date: form.iep_re_eval_date || null,
      parent_phone: form.parent_phone || null,
      parent_phone_2: form.parent_phone_2 || null,
      parent_email: form.parent_email || null,
      notes: form.notes || null,
      required_minutes_per_week: parseOverrideMinutes(form.required_minutes_per_week),
    }).eq("id", studentId);

    // Service minutes live on the IEP record, which is what the weekly report
    // reads first. Saving is skipped entirely when the field was left blank and
    // there is no IEP row yet, so editing an unrelated field never creates one.
    const iepMinutes = form.iep_service_minutes.trim();
    if (currentIepId) {
      const { error } = await supabase
        .from("student_ieps")
        .update({ service_minutes: iepMinutes || null })
        .eq("id", currentIepId);
      if (error) {
        setSaving(false);
        alert("Saved the student, but the service minutes did not save: " + error.message);
        return;
      }
    } else if (iepMinutes) {
      const { error } = await supabase
        .from("student_ieps")
        .insert({ student_id: studentId, iep_year: null, service_minutes: iepMinutes });
      if (error) {
        setSaving(false);
        alert("Saved the student, but the service minutes did not save: " + error.message);
        return;
      }
    }

    // Update existing goals
    for (const goal of existingGoals) {
      await supabase.from("goals").update({ description: goal.description }).eq("id", goal.id);
    }

    // Insert new goals
    const validNew = newGoals.filter((g) => g.description.trim());
    if (validNew.length > 0) {
      const nextNum = (existingGoals.length > 0 ? Math.max(...existingGoals.map((g) => g.goal_number)) : 0) + 1;
      await supabase.from("goals").insert(
        validNew.map((g, i) => ({
          student_id: studentId,
          goal_number: nextNum + i,
          description: g.description.trim(),
        }))
      );
    }

    router.push(`/admin/students/${studentId}`);
  }

  async function archiveGoal(goalId: string) {
    const { error: archiveError } = await supabase.from("goals").update({ archived: true }).eq("id", goalId);
    if (archiveError) { alert("Failed to archive goal: " + archiveError.message); return; }

    const remaining = existingGoals.filter((g) => g.id !== goalId);
    // Renumber remaining goals sequentially
    for (let i = 0; i < remaining.length; i++) {
      const newNum = i + 1;
      if (remaining[i].goal_number !== newNum) {
        const goalIdToUpdate = remaining[i].id;
        remaining[i] = { ...remaining[i], goal_number: newNum };
        const { error } = await supabase.from("goals").update({ goal_number: newNum }).eq("id", goalIdToUpdate);
        if (error) { await loadData(); return; }
      }
    }
    setExistingGoals(remaining);
  }

  const inputClass = "w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 focus:bg-white outline-none transition-all text-sm text-slate-900 placeholder:text-slate-400";

  return (
    <div className="max-w-2xl">
      <h1 className="text-xl font-semibold text-slate-900 tracking-tight mb-6">Edit Student</h1>

      <form onSubmit={handleSubmit} className="space-y-6">
        <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm p-6 space-y-4">
          <h2 className="font-semibold text-slate-900 text-[15px]">Student Info</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Name *</label>
              <input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={inputClass} />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">School *</label>
              <select required value={form.school_id} onChange={(e) => setForm({ ...form, school_id: e.target.value })}
                className={`${inputClass} cursor-pointer`}>
                <option value="">Select a school...</option>
                {schools.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Student Number</label>
              <input value={form.student_number} onChange={(e) => setForm({ ...form, student_number: e.target.value })} className={inputClass} />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Date of Birth</label>
              <input type="date" value={form.date_of_birth} onChange={(e) => setForm({ ...form, date_of_birth: e.target.value })} className={inputClass} />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Grade</label>
              <input value={form.grade} onChange={(e) => setForm({ ...form, grade: e.target.value })} className={inputClass} placeholder="K, 1, 2..." />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Teacher</label>
              <input value={form.teacher} onChange={(e) => setForm({ ...form, teacher: e.target.value })} className={inputClass} />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Eligibility</label>
              <input value={form.eligibility} onChange={(e) => setForm({ ...form, eligibility: e.target.value })} className={inputClass} placeholder="SI, LI, DD..." />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Re-Eval Date</label>
              <input type="date" value={form.iep_re_eval_date} onChange={(e) => setForm({ ...form, iep_re_eval_date: e.target.value })} className={inputClass} />
            </div>
            <div className="md:col-span-2">
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">
                Service Minutes
              </label>
              <input
                value={form.iep_service_minutes}
                onChange={(e) => setForm({ ...form, iep_service_minutes: e.target.value })}
                className={inputClass}
                placeholder="30 MPW, SI- 30 MPW LI- 30 MPW, Consult, 120 MPM..."
              />
              {serviceMinutesText && serviceMinutesText !== form.iep_service_minutes && (
                <p className="text-[11px] text-slate-400 mt-1.5">
                  The original imported record still says &ldquo;{serviceMinutesText}&rdquo;. The IEP
                  value above is the one used.
                </p>
              )}
            </div>
            <div className="md:col-span-2">
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">
                Required Minutes / Week
              </label>
              <input
                type="number"
                min="1"
                value={form.required_minutes_per_week}
                onChange={(e) => setForm({ ...form, required_minutes_per_week: e.target.value })}
                className={inputClass}
                placeholder="Leave blank to read it from the service minutes above"
              />
              <WeeklyMinutesHint
                iepServiceMinutes={form.iep_service_minutes}
                serviceMinutes={serviceMinutesText}
                override={form.required_minutes_per_week}
              />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Parent Phone</label>
              <input value={form.parent_phone} onChange={(e) => setForm({ ...form, parent_phone: e.target.value })} className={inputClass} />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Parent Phone 2</label>
              <input value={form.parent_phone_2} onChange={(e) => setForm({ ...form, parent_phone_2: e.target.value })} className={inputClass} />
            </div>
            <div className="md:col-span-2">
              <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Parent Email</label>
              <input type="email" value={form.parent_email} onChange={(e) => setForm({ ...form, parent_email: e.target.value })} className={inputClass} />
            </div>
          </div>
          <div>
            <label className="block text-[13px] font-medium text-slate-700 mb-1.5">Notes</label>
            <textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={3} className={inputClass} />
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-slate-900 text-[15px]">IEP Goals</h2>
            <button type="button" onClick={() => setNewGoals([...newGoals, { description: "" }])}
              className="text-[13px] text-teal-600 hover:text-teal-700 font-medium cursor-pointer">+ Add Goal</button>
          </div>

          {existingGoals.map((goal) => (
            <div key={goal.id} className="flex gap-2">
              <span className="text-[13px] text-slate-400 mt-3 w-6 shrink-0 tabular-nums">#{goal.goal_number}</span>
              <textarea value={goal.description} onChange={(e) => updateExistingGoal(goal.id, e.target.value)} rows={2}
                className={`flex-1 ${inputClass}`} />
              <button type="button" onClick={() => archiveGoal(goal.id)}
                className="text-slate-300 hover:text-red-500 transition-colors cursor-pointer px-2">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          ))}

          {newGoals.map((goal, i) => (
            <div key={`new-${i}`} className="flex gap-2">
              <span className="text-[13px] text-emerald-500 mt-3 w-6 shrink-0">+</span>
              <textarea value={goal.description}
                onChange={(e) => { const u = [...newGoals]; u[i].description = e.target.value; setNewGoals(u); }}
                placeholder="New goal description..." rows={2}
                className="flex-1 px-3.5 py-2.5 bg-emerald-50/50 border border-emerald-200 rounded-lg focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 focus:bg-white outline-none transition-all text-sm text-slate-900 placeholder:text-slate-400" />
              <button type="button"
                onClick={() => setNewGoals(newGoals.filter((_, j) => j !== i))}
                className="text-slate-300 hover:text-red-500 transition-colors cursor-pointer px-2">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          ))}
        </div>

        <div className="flex gap-3 items-center">
          <button type="submit" disabled={saving}
            className="bg-teal-600 hover:bg-teal-700 text-white px-6 py-2.5 rounded-lg font-medium text-[13px] transition-colors disabled:opacity-50 cursor-pointer">
            {saving ? "Saving..." : "Save Changes"}
          </button>
          <button type="button" onClick={() => router.back()}
            className="px-6 py-2.5 rounded-lg font-medium text-[13px] text-slate-500 hover:bg-slate-100 transition-colors cursor-pointer">Cancel</button>
          <div className="flex-1" />
          {isAdmin && (
          <button type="button" disabled={deleting} onClick={async () => {
            if (!confirm("Archive this student? They will be hidden from the active list but can be restored later.")) return;
            setDeleting(true);
            await supabase.from("students").update({ archived: true }).eq("id", studentId);
            router.push("/admin/students");
          }}
            className="px-4 py-2.5 rounded-lg font-medium text-[13px] text-red-600 hover:bg-red-50 border border-red-200 transition-colors cursor-pointer disabled:opacity-50">
            {deleting ? "Archiving..." : "Archive Student"}
          </button>
          )}
        </div>
      </form>
    </div>
  );
}

/**
 * Explains what the weekly schedule report will use for this student, so the
 * override only has to be filled in for IEP text the parser can't read.
 */
function WeeklyMinutesHint({
  iepServiceMinutes,
  serviceMinutes,
  override,
}: {
  iepServiceMinutes: string | null;
  serviceMinutes: string | null;
  override: string;
}) {
  const overrideValue = parseOverrideMinutes(override);
  const parsed = getWeeklyRequirement({
    iepText: iepServiceMinutes,
    studentText: serviceMinutes,
  });
  // Name the record the number came from, so it's obvious which one to edit.
  const whereFrom = parsed.source === "iep" ? "the current IEP" : "the student record";

  if (overrideValue) {
    return (
      <p className="text-[11px] text-teal-700 mt-1.5">
        Weekly report will use <span className="font-medium">{overrideValue} min/week</span>
        {parsed.text ? <> — overriding {whereFrom}, which says &ldquo;{parsed.text}&rdquo;</> : null}.
      </p>
    );
  }

  if (parsed.minutes) {
    return (
      <p className="text-[11px] text-slate-400 mt-1.5">
        Read from {whereFrom} (&ldquo;{parsed.text}&rdquo;):{" "}
        <span className="font-medium text-slate-600">{parsed.minutes} min/week</span>. No need to set anything here.
      </p>
    );
  }

  // "Consult" and monthly minutes are answers, not gaps: the student genuinely
  // has no weekly obligation, so leaving the report is correct and there is
  // nothing to fix. Only unreadable or missing text needs a nudge.
  const deliberate = parsed.reason === "consult" || parsed.reason === "monthly";
  const why =
    parsed.reason === "monthly" ? "those are monthly minutes, which the weekly report doesn't cover" :
    parsed.reason === "consult" ? "consult-only students have no weekly minutes to fall short of" :
    parsed.reason === "empty" ? "no service minutes are recorded" :
    "the wording isn't one we can read";

  return (
    <p className={`text-[11px] mt-1.5 ${deliberate ? "text-slate-400" : "text-amber-700"}`}>
      Not tracked on the weekly report
      {parsed.text ? <> — {whereFrom} says &ldquo;{parsed.text}&rdquo;, and {why}</> : <> — {why}</>}.
      {deliberate ? null : " Fill in the service minutes above, or set a number here, to include this student."}
    </p>
  );
}
