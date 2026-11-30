"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { formatLocalDate } from "@/lib/utils";
import {
  getWeeklyRequirement,
  getDeliveredMinutes,
  getMonthlyRequirement,
  requiresConsult,
  isMonthlyOnly,
} from "@/lib/service-minutes";

interface ScheduleSession {
  id: string;
  date: string;
  service_time: string | null;
  service_type: "pull_out" | "push_in" | "consult" | null;
  push_in_notes: string | null;
  occurred: boolean | null;
  no_show_type: "student_absent" | "school_activity" | "school_closure" | null;
  student: { id: string; name: string; school: { id: string; name: string; archived: boolean } | null } | null;
}

interface ScheduleStudent {
  id: string;
  name: string;
  school_id: string;
  /** `students.service_minutes` — the import field, a fallback only. */
  service_minutes: string | null;
  /** `service_minutes` from the student's current IEP, which takes precedence. */
  iep_service_minutes: string | null;
  required_minutes_per_week: number | null;
  school: { id: string; name: string; archived: boolean } | null;
}

/**
 * A student who was seen this week but fell short of their weekly IEP minutes.
 * `delivered` counts sessions that happened; `excused` covers time lost to a
 * student absence or a school closure, which isn't ours to make up.
 */
/** A consult-owing student with no consult logged in the month on screen. */
interface ConsultDue {
  student: ScheduleStudent;
  /** Most recent consult of any month, or null if there has never been one. */
  lastConsult: string | null;
}

/** An MPM student under their monthly minutes so far this month. */
interface MonthlyShortfall {
  student: ScheduleStudent;
  required: number;
  delivered: number;
  excused: number;
}

interface ShortfallStudent {
  student: ScheduleStudent;
  required: number;
  delivered: number;
  excused: number;
}

// Fold every SLAM Tampa campus (Elementary/Middle/High) into a single group
// so the whole day at that site reads as one section on the schedule.
function groupKeyFor(schoolId: string, schoolName: string): { key: string; label: string } {
  if (/^slam\s+tampa/i.test(schoolName)) return { key: "__slam_tampa__", label: "SLAM Tampa" };
  return { key: schoolId, label: schoolName };
}

// Parse "9:00-9:30 AM", "9:00 AM - 9:45 AM", "9-9:30 am" → { start, end } in minutes.
// Work hours are 8am–3pm, so a bare hour of 1, 2, or 3 (no AM/PM entered)
// is assumed to mean PM. Every other bare hour stays AM.
function parseTimeRange(raw: string | null): { start: number; end: number } | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase().replace(/[–—]/g, "-");
  const timeToken = /(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/;
  const rangeRe = new RegExp(`${timeToken.source}\\s*-\\s*${timeToken.source}`, "i");
  const m = s.match(rangeRe);
  if (!m) return null;
  const parseTime = (h: string, mm: string | undefined, ap: string | undefined, otherAp: string | undefined) => {
    let hr = parseInt(h);
    const min = mm ? parseInt(mm) : 0;
    const ampm = (ap || otherAp || "").replace(/\./g, "").toLowerCase();
    if (ampm.startsWith("p") && hr < 12) hr += 12;
    else if (ampm.startsWith("a") && hr === 12) hr = 0;
    else if (!ampm && hr >= 1 && hr <= 3) hr += 12; // afternoon-by-default within work hours
    return hr * 60 + min;
  };
  const start = parseTime(m[1], m[2], m[3], m[6]);
  let end = parseTime(m[4], m[5], m[6], m[3]);
  if (end <= start) end += 12 * 60;
  if (end - start > 8 * 60 || end - start <= 0) return null;
  return { start, end };
}

function startOfWeekMonday(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d;
}

function isoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function endOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0);
}

function addDays(date: Date, n: number): Date {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

function formatMinutes(min: number): string {
  const h24 = Math.floor(min / 60);
  const m = min % 60;
  const ampm = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
}

// Assign each session in a day column a horizontal lane so overlapping
// sessions render side-by-side. Sessions that don't overlap share lane 0.
// Returns each session augmented with { lane, lanes } where `lanes` is
// the number of concurrent columns needed at its widest point.
type PlacedSession = ScheduleSession & { start: number; end: number; lane: number; lanes: number };

function placeInLanes(sessions: (ScheduleSession & { start: number; end: number })[]): PlacedSession[] {
  const sorted = [...sessions].sort((a, b) => a.start - b.start || a.end - b.end);
  const placed: PlacedSession[] = [];
  // Cluster sessions that overlap transitively, then assign lanes per cluster
  // so the `lanes` count reflects the widest concurrent stack in that cluster.
  let clusterStart = 0;
  while (clusterStart < sorted.length) {
    let clusterEnd = clusterStart;
    let clusterMaxEnd = sorted[clusterStart].end;
    while (clusterEnd + 1 < sorted.length && sorted[clusterEnd + 1].start < clusterMaxEnd) {
      clusterEnd += 1;
      if (sorted[clusterEnd].end > clusterMaxEnd) clusterMaxEnd = sorted[clusterEnd].end;
    }
    const cluster = sorted.slice(clusterStart, clusterEnd + 1);
    // Greedy first-fit into lanes; each lane tracks its current end time.
    const laneEnds: number[] = [];
    const clusterPlaced: PlacedSession[] = [];
    for (const s of cluster) {
      let lane = laneEnds.findIndex((end) => end <= s.start);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(s.end);
      } else {
        laneEnds[lane] = s.end;
      }
      clusterPlaced.push({ ...s, lane, lanes: 0 });
    }
    const lanes = laneEnds.length;
    for (const p of clusterPlaced) p.lanes = lanes;
    placed.push(...clusterPlaced);
    clusterStart = clusterEnd + 1;
  }
  return placed;
}

// Distinct pastel palettes cycled through — used for per-student swatches.
const STUDENT_PALETTES = [
  { bg: "bg-teal-100", text: "text-teal-800", border: "border-teal-200" },
  { bg: "bg-violet-100", text: "text-violet-800", border: "border-violet-200" },
  { bg: "bg-amber-100", text: "text-amber-800", border: "border-amber-200" },
  { bg: "bg-rose-100", text: "text-rose-800", border: "border-rose-200" },
  { bg: "bg-sky-100", text: "text-sky-800", border: "border-sky-200" },
  { bg: "bg-emerald-100", text: "text-emerald-800", border: "border-emerald-200" },
  { bg: "bg-indigo-100", text: "text-indigo-800", border: "border-indigo-200" },
  { bg: "bg-orange-100", text: "text-orange-800", border: "border-orange-200" },
];

function paletteFor(id: string | undefined): typeof STUDENT_PALETTES[number] {
  if (!id) return { bg: "bg-slate-100", text: "text-slate-700", border: "border-slate-200" };
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) & 0xffffffff;
  return STUDENT_PALETTES[Math.abs(hash) % STUDENT_PALETTES.length];
}

const SLOT_MINUTES = 15;
const PIXELS_PER_SLOT = 18;

export default function SchedulePage() {
  const supabase = createClient();
  const [weekStart, setWeekStart] = useState(() => startOfWeekMonday(new Date()));
  const [sessions, setSessions] = useState<ScheduleSession[]>([]);
  // Sessions for the whole calendar month on screen, for the monthly panels.
  const [monthSessions, setMonthSessions] = useState<ScheduleSession[]>([]);
  // Most recent consult per student, across all time.
  const [lastConsultByStudent, setLastConsultByStudent] = useState<Map<string, string>>(new Map());
  const [students, setStudents] = useState<ScheduleStudent[]>([]);
  const [loading, setLoading] = useState(true);
  const [includeWeekend, setIncludeWeekend] = useState(false);

  const weekEnd = useMemo(() => addDays(weekStart, includeWeekend ? 6 : 4), [weekStart, includeWeekend]);
  const dayCount = includeWeekend ? 7 : 5;

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      const monthFrom = isoDate(startOfMonth(weekStart));
      const monthTo = isoDate(endOfMonth(weekStart));
      const [{ data: sessData }, { data: studData }, { data: iepData }, { data: monthData }, { data: consultData }] = await Promise.all([
        supabase
          .from("sessions")
          .select("id, date, service_time, service_type, push_in_notes, occurred, no_show_type, student:students(id, name, school:schools(id, name, archived))")
          .gte("date", isoDate(weekStart))
          .lte("date", isoDate(weekEnd))
          .order("date"),
        supabase
          .from("students")
          .select("id, name, school_id, service_minutes, required_minutes_per_week, school:schools(id, name, archived)")
          .eq("archived", false)
          .order("name"),
        // Current IEP only (iep_year null). Its service minutes are kept up to
        // date as IEPs are revised, so they win over students.service_minutes.
        supabase
          .from("student_ieps")
          .select("student_id, service_minutes")
          .is("iep_year", null),
        // The month the displayed week falls in. A week straddling two months
        // reports against the month its Monday is in.
        supabase
          .from("sessions")
          .select("id, date, service_time, service_type, occurred, no_show_type, student:students(id)")
          .gte("date", monthFrom)
          .lte("date", monthTo),
        // Every consult ever, so a student can be told when theirs last was
        // rather than just that this month's is missing.
        supabase
          .from("sessions")
          .select("date, student_id")
          .eq("service_type", "consult")
          .order("date", { ascending: false }),
      ]);
      if (!cancelled) {
        const iepByStudent = new Map<string, string | null>(
          ((iepData || []) as { student_id: string; service_minutes: string | null }[])
            .map((r) => [r.student_id, r.service_minutes])
        );
        setSessions((sessData || []) as unknown as ScheduleSession[]);
        setMonthSessions((monthData || []) as unknown as ScheduleSession[]);
        const lastConsult = new Map<string, string>();
        for (const row of ((consultData || []) as { date: string; student_id: string }[])) {
          // Ordered newest first, so the first sighting of a student is theirs.
          if (!lastConsult.has(row.student_id)) lastConsult.set(row.student_id, row.date);
        }
        setLastConsultByStudent(lastConsult);
        setStudents(
          ((studData || []) as unknown as ScheduleStudent[]).map((s) => ({
            ...s,
            iep_service_minutes: iepByStudent.get(s.id) ?? null,
          }))
        );
        if (!includeWeekend && (sessData || []).some((s: { date: string }) => {
          const d = new Date(s.date + "T00:00:00");
          const dayIdx = (d.getDay() + 6) % 7;
          return dayIdx >= 5;
        })) {
          setIncludeWeekend(true);
        }
        setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [weekStart, weekEnd, includeWeekend, supabase]);

  // Group by school → sessions + full active roster for that school. A student
  // shows up in `unseenStudents` when they have no occurred session in this
  // week (no-shows count as not seen, per Rachel's ask). SLAM Tampa campuses
  // are folded into one section for both the schedule and the roster.
  const schoolGroups = useMemo(() => {
    const map = new Map<string, {
      schoolId: string;
      schoolName: string;
      sessions: ScheduleSession[];
      roster: ScheduleStudent[];
    }>();

    for (const s of sessions) {
      if (s.student?.school?.archived) continue; // school retired — hide from schedule
      const rawId = s.student?.school?.id || "__none__";
      const rawName = s.student?.school?.name || "No school assigned";
      const { key, label } = groupKeyFor(rawId, rawName);
      let bucket = map.get(key);
      if (!bucket) {
        bucket = { schoolId: key, schoolName: label, sessions: [], roster: [] };
        map.set(key, bucket);
      }
      bucket.sessions.push(s);
    }

    for (const st of students) {
      if (st.school?.archived) continue;
      const rawId = st.school?.id || st.school_id || "__none__";
      const rawName = st.school?.name || "No school assigned";
      const { key, label } = groupKeyFor(rawId, rawName);
      let bucket = map.get(key);
      if (!bucket) {
        bucket = { schoolId: key, schoolName: label, sessions: [], roster: [] };
        map.set(key, bucket);
      }
      bucket.roster.push(st);
    }

    // A student counts as "seen" if the session occurred, OR if it didn't
    // occur for a reason outside our control (student absent, school closed).
    // A school-activity pull-out doesn't count — we could have seen them.
    const countsAsSeen = (s: ScheduleSession) => {
      if (s.occurred !== false) return true;
      return s.no_show_type === "student_absent" || s.no_show_type === "school_closure";
    };

    return Array.from(map.values())
      .map((g) => {
        const seenIds = new Set(
          g.sessions
            .filter((s) => s.student?.id && countsAsSeen(s))
            .map((s) => s.student!.id)
        );
        const unseenStudents = g.roster
          .filter((st) => !seenIds.has(st.id))
          // A student on a consult or on monthly minutes owes no weekly
          // therapy, so missing a week is not a miss. The monthly panels
          // below track them instead of nagging here every single week.
          // Students with no readable minutes at all stay listed.
          .filter(
            (st) =>
              !isMonthlyOnly({
                iepText: st.iep_service_minutes,
                studentText: st.service_minutes,
                override: st.required_minutes_per_week,
              })
          )
          .sort((a, b) => a.name.localeCompare(b.name));

        // Minute-level check, for students we know a weekly requirement for.
        // Students seen zero times are already covered by `unseenStudents`, so
        // this only reports partial weeks — e.g. a 60 MPW student who got one
        // 30-minute session. An absence or school closure is treated as time
        // we can't be faulted for and closes the gap the same as a session.
        const minutesByStudent = new Map<string, { delivered: number; excused: number }>();
        for (const s of g.sessions) {
          const id = s.student?.id;
          if (!id) continue;
          const bucket = minutesByStudent.get(id) || { delivered: 0, excused: 0 };
          // Both delivered and excused time are read from the session's own
          // logged time — usually 30 minutes, sometimes less. A blank or
          // unreadable time falls back to a standard session.
          // A consult is contact but not direct service, so it yields zero
          // here while still keeping the student off the "not seen" list.
          const mins = getDeliveredMinutes(s);
          if (s.occurred !== false) bucket.delivered += mins;
          else if (s.no_show_type === "student_absent" || s.no_show_type === "school_closure") bucket.excused += mins;
          minutesByStudent.set(id, bucket);
        }

        const shortfallStudents: ShortfallStudent[] = g.roster
          .filter((st) => seenIds.has(st.id))
          .map((st) => {
            const { minutes: required } = getWeeklyRequirement({
              iepText: st.iep_service_minutes,
              studentText: st.service_minutes,
              override: st.required_minutes_per_week,
            });
            const tally = minutesByStudent.get(st.id) || { delivered: 0, excused: 0 };
            return { student: st, required: required ?? 0, delivered: tally.delivered, excused: tally.excused };
          })
          .filter((r) => r.required > 0 && r.delivered + r.excused < r.required)
          .sort((a, b) => {
            const gapA = a.required - a.delivered - a.excused;
            const gapB = b.required - b.delivered - b.excused;
            return gapB - gapA || a.student.name.localeCompare(b.student.name);
          });

        // --- monthly view ------------------------------------------------
        // A consult is owed once a calendar month and keeps showing until one
        // is logged, which is the whole point: it should nag until done.
        const consultDoneThisMonth = new Set(
          monthSessions
            .filter((m) => m.service_type === "consult" && m.occurred !== false && m.student?.id)
            .map((m) => m.student!.id)
        );
        const consultsDue: ConsultDue[] = g.roster
          .filter(
            (st) =>
              requiresConsult({
                iepText: st.iep_service_minutes,
                studentText: st.service_minutes,
              }) && !consultDoneThisMonth.has(st.id)
          )
          .map((st) => ({ student: st, lastConsult: lastConsultByStudent.get(st.id) ?? null }))
          // Longest since their last consult first; never-consulted at the top.
          .sort((a, b) => (a.lastConsult || "").localeCompare(b.lastConsult || "") || a.student.name.localeCompare(b.student.name));

        // Monthly minutes, counted over the calendar month the same way the
        // weekly figure is counted over the week: consults are worth nothing,
        // and an absence or closure closes the gap.
        const monthlyByStudent = new Map<string, { delivered: number; excused: number }>();
        for (const m of monthSessions) {
          const id = m.student?.id;
          if (!id) continue;
          const bucket = monthlyByStudent.get(id) || { delivered: 0, excused: 0 };
          const mins = getDeliveredMinutes(m);
          if (m.occurred !== false) bucket.delivered += mins;
          else if (m.no_show_type === "student_absent" || m.no_show_type === "school_closure") bucket.excused += mins;
          monthlyByStudent.set(id, bucket);
        }
        const monthlyShortfall: MonthlyShortfall[] = g.roster
          .map((st) => {
            const { minutes: required } = getMonthlyRequirement({
              iepText: st.iep_service_minutes,
              studentText: st.service_minutes,
            });
            const tally = monthlyByStudent.get(st.id) || { delivered: 0, excused: 0 };
            return { student: st, required: required ?? 0, delivered: tally.delivered, excused: tally.excused };
          })
          .filter((r) => r.required > 0 && r.delivered + r.excused < r.required)
          .sort((a, b) => {
            const gapA = a.required - a.delivered - a.excused;
            const gapB = b.required - b.delivered - b.excused;
            return gapB - gapA || a.student.name.localeCompare(b.student.name);
          });

        return { ...g, unseenStudents, shortfallStudents, consultsDue, monthlyShortfall };
      })
      .sort((a, b) => a.schoolName.localeCompare(b.schoolName));
  }, [sessions, students, monthSessions, lastConsultByStudent]);

  const totalScheduled = sessions.length;

  return (
    <div>
      <div className="flex items-center justify-between mb-6 flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 tracking-tight">Weekly Schedule</h1>
          <p className="text-slate-400 text-sm mt-1">
            {formatLocalDate(isoDate(weekStart), { month: "long", day: "numeric" })} – {formatLocalDate(isoDate(weekEnd), { month: "long", day: "numeric", year: "numeric" })}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setWeekStart(addDays(weekStart, -7))}
            className="px-3 py-2 rounded-lg text-slate-500 hover:bg-slate-100 transition-colors cursor-pointer"
            aria-label="Previous week"
          >
            ← Prev
          </button>
          <button
            onClick={() => setWeekStart(startOfWeekMonday(new Date()))}
            className="px-3 py-2 rounded-lg text-[13px] font-medium text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
          >
            Today
          </button>
          <button
            onClick={() => setWeekStart(addDays(weekStart, 7))}
            className="px-3 py-2 rounded-lg text-slate-500 hover:bg-slate-100 transition-colors cursor-pointer"
            aria-label="Next week"
          >
            Next →
          </button>
          <label className="ml-3 inline-flex items-center gap-2 text-[13px] text-slate-500 cursor-pointer">
            <input type="checkbox" checked={includeWeekend}
              onChange={(e) => setIncludeWeekend(e.target.checked)}
              className="rounded border-slate-300 text-teal-600 focus:ring-teal-500/20 cursor-pointer" />
            Weekend
          </label>
        </div>
      </div>

      {loading ? (
        <p className="text-slate-400 text-sm py-10 text-center">Loading schedule...</p>
      ) : totalScheduled === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm p-10 text-center">
          <p className="text-slate-400 text-sm">No sessions logged for this week.</p>
        </div>
      ) : (
        <div className="space-y-8">
          {schoolGroups.map((group) => (
            <SchoolSchedule
              key={group.schoolId}
              schoolName={group.schoolName}
              sessions={group.sessions}
              unseenStudents={group.unseenStudents}
              shortfallStudents={group.shortfallStudents}
              consultsDue={group.consultsDue}
              monthlyShortfall={group.monthlyShortfall}
              monthLabel={formatLocalDate(isoDate(startOfMonth(weekStart)), { month: "long", year: "numeric" })}
              weekStart={weekStart}
              dayCount={dayCount}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SchoolSchedule({
  schoolName,
  sessions,
  unseenStudents,
  shortfallStudents,
  consultsDue,
  monthlyShortfall,
  monthLabel,
  weekStart,
  dayCount,
}: {
  schoolName: string;
  sessions: ScheduleSession[];
  unseenStudents: ScheduleStudent[];
  shortfallStudents: ShortfallStudent[];
  consultsDue: ConsultDue[];
  monthlyShortfall: MonthlyShortfall[];
  monthLabel: string;
  weekStart: Date;
  dayCount: number;
}) {
  // Build per-day columns with placed sessions and an "unscheduled" bucket.
  const dayColumns = useMemo(() => {
    const cols: { date: Date; scheduled: PlacedSession[]; unscheduled: ScheduleSession[] }[] = [];
    for (let i = 0; i < dayCount; i++) cols.push({ date: addDays(weekStart, i), scheduled: [], unscheduled: [] });
    const perDayRaw: (ScheduleSession & { start: number; end: number })[][] = Array.from({ length: dayCount }, () => []);
    for (const s of sessions) {
      const sDate = new Date(s.date + "T00:00:00");
      const idx = Math.round((sDate.getTime() - weekStart.getTime()) / (24 * 60 * 60 * 1000));
      if (idx < 0 || idx >= dayCount) continue;
      const range = parseTimeRange(s.service_time);
      if (range) perDayRaw[idx].push({ ...s, start: range.start, end: range.end });
      else cols[idx].unscheduled.push(s);
    }
    for (let i = 0; i < dayCount; i++) cols[i].scheduled = placeInLanes(perDayRaw[i]);
    return cols;
  }, [sessions, weekStart, dayCount]);

  const { minMinute, maxMinute } = useMemo(() => {
    let min = 8 * 60;
    let max = 15 * 60;
    for (const c of dayColumns) {
      for (const s of c.scheduled) {
        if (s.start < min) min = s.start;
        if (s.end > max) max = s.end;
      }
    }
    min = Math.floor(min / SLOT_MINUTES) * SLOT_MINUTES;
    max = Math.ceil(max / SLOT_MINUTES) * SLOT_MINUTES;
    return { minMinute: min, maxMinute: max };
  }, [dayColumns]);

  const totalSlots = Math.max(1, (maxMinute - minMinute) / SLOT_MINUTES);
  const gridHeight = totalSlots * PIXELS_PER_SLOT;
  const hourLines: number[] = [];
  const firstHour = Math.ceil(minMinute / 60) * 60;
  for (let m = firstHour; m <= maxMinute; m += 60) hourLines.push(m);

  const scheduledCount = dayColumns.reduce((n, c) => n + c.scheduled.length, 0);
  const unscheduledCount = dayColumns.reduce((n, c) => n + c.unscheduled.length, 0);

  return (
    <section>
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-[16px] font-semibold text-slate-900 tracking-tight">{schoolName}</h2>
        <p className="text-[12px] text-slate-400 tabular-nums">
          {scheduledCount + unscheduledCount} {scheduledCount + unscheduledCount === 1 ? "session" : "sessions"}
        </p>
      </div>

      <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        {/* Day header row */}
        <div className="grid border-b border-slate-100" style={{ gridTemplateColumns: `56px repeat(${dayCount}, 1fr)` }}>
          <div />
          {dayColumns.map((c, i) => {
            const isToday = isoDate(c.date) === isoDate(new Date());
            return (
              <div key={i} className={`px-3 py-3 text-center border-l border-slate-100 ${isToday ? "bg-teal-50/60" : ""}`}>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  {c.date.toLocaleDateString("en-US", { weekday: "short" })}
                </p>
                <p className={`text-[15px] font-semibold mt-0.5 tabular-nums ${isToday ? "text-teal-700" : "text-slate-900"}`}>
                  {c.date.getDate()}
                </p>
              </div>
            );
          })}
        </div>

        {/* Grid body */}
        <div className="grid" style={{ gridTemplateColumns: `56px repeat(${dayCount}, 1fr)` }}>
          {/* Time axis */}
          <div className="relative border-r border-slate-100" style={{ height: gridHeight }}>
            {hourLines.map((m) => (
              <div key={m} className="absolute right-2 text-[11px] text-slate-400 tabular-nums"
                style={{ top: ((m - minMinute) / SLOT_MINUTES) * PIXELS_PER_SLOT - 6 }}>
                {formatMinutes(m).replace(":00 ", " ")}
              </div>
            ))}
          </div>

          {dayColumns.map((col, colIdx) => {
            const isToday = isoDate(col.date) === isoDate(new Date());
            return (
              <div key={colIdx} className={`relative border-l border-slate-100 ${isToday ? "bg-teal-50/40" : ""}`}
                style={{ height: gridHeight }}>
                {hourLines.map((m) => (
                  <div key={m} className="absolute left-0 right-0 border-t border-slate-100"
                    style={{ top: ((m - minMinute) / SLOT_MINUTES) * PIXELS_PER_SLOT }} />
                ))}
                {col.scheduled.map((s) => {
                  const top = ((s.start - minMinute) / SLOT_MINUTES) * PIXELS_PER_SLOT;
                  const height = Math.max(PIXELS_PER_SLOT * 1.5, ((s.end - s.start) / SLOT_MINUTES) * PIXELS_PER_SLOT);
                  const pal = paletteFor(s.student?.id);
                  const didNotOccur = s.occurred === false;
                  const noShowLabel =
                    s.no_show_type === "student_absent" ? "absent" :
                    s.no_show_type === "school_activity" ? "school activity" :
                    s.no_show_type === "school_closure" ? "school closed" : null;
                  const widthPct = 100 / s.lanes;
                  const leftPct = s.lane * widthPct;
                  return (
                    <Link
                      key={s.id}
                      href={`/admin/students/${s.student?.id}`}
                      className={`absolute rounded-md border px-1.5 py-1 overflow-hidden hover:shadow-md transition-shadow cursor-pointer ${pal.bg} ${pal.text} ${pal.border} ${didNotOccur ? "opacity-60" : ""}`}
                      style={{
                        top,
                        height,
                        left: `calc(${leftPct}% + 2px)`,
                        width: `calc(${widthPct}% - 4px)`,
                      }}
                      title={`${s.student?.name} · ${formatMinutes(s.start)}–${formatMinutes(s.end)}${noShowLabel ? " · " + noShowLabel : ""}${s.push_in_notes ? " · " + s.push_in_notes : ""}`}
                    >
                      <p className={`text-[11px] font-semibold leading-tight truncate ${didNotOccur ? "line-through decoration-1" : ""}`}>
                        {s.student?.name}
                      </p>
                      <p className="text-[10px] leading-tight opacity-75 truncate">
                        {formatMinutes(s.start).replace(" ", "").toLowerCase()}–{formatMinutes(s.end).replace(" ", "").toLowerCase()}
                        {noShowLabel ? " · " + noShowLabel : s.service_type === "push_in" ? " · push-in" : s.service_type === "consult" ? " · consult" : ""}
                      </p>
                    </Link>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      {unscheduledCount > 0 && (
        <div className="mt-3 bg-white rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[12px] font-medium text-slate-500">Sessions without a time</p>
            <p className="text-[10px] text-slate-400">Add a time to place them on the grid.</p>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
            {dayColumns.map((c, i) =>
              c.unscheduled.length === 0 ? null : (
                <div key={i} className="space-y-1.5">
                  <p className="text-[10px] font-medium uppercase tracking-wide text-slate-400">
                    {c.date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}
                  </p>
                  {c.unscheduled.map((s) => {
                    const pal = paletteFor(s.student?.id);
                    return (
                      <Link key={s.id} href={`/admin/students/${s.student?.id}`}
                        className={`block rounded-md border px-2 py-1.5 ${pal.bg} ${pal.text} ${pal.border} hover:shadow-sm transition-shadow cursor-pointer`}>
                        <p className="text-[11px] font-semibold leading-tight truncate">{s.student?.name}</p>
                        {s.occurred === false && (
                          <p className="text-[10px] leading-tight opacity-70">did not occur</p>
                        )}
                      </Link>
                    );
                  })}
                </div>
              )
            )}
          </div>
        </div>
      )}

      {unseenStudents.length > 0 && (
        <div className="mt-3 bg-amber-50/50 rounded-xl border border-amber-200/70 shadow-sm p-4">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[12px] font-semibold text-amber-800">
              Not seen this week ({unseenStudents.length})
            </p>
            <p className="text-[10px] text-amber-700/70">Absences &amp; school closures still count as seen; only sessions never held (or lost to a school activity) are listed here.</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {unseenStudents.map((st) => (
              <Link key={st.id} href={`/admin/students/${st.id}`}
                className="inline-block rounded-md bg-white border border-amber-200 text-amber-900 px-2 py-1 text-[12px] font-medium hover:bg-amber-100 hover:border-amber-300 transition-colors cursor-pointer">
                {st.name}
              </Link>
            ))}
          </div>
        </div>
      )}

      {shortfallStudents.length > 0 && (
        <div className="mt-3 bg-orange-50/50 rounded-xl border border-orange-200/70 shadow-sm p-4">
          <div className="flex items-center justify-between mb-2 gap-3">
            <p className="text-[12px] font-semibold text-orange-800">
              Short on weekly minutes ({shortfallStudents.length})
            </p>
            <p className="text-[10px] text-orange-700/70">
              Seen this week, but under their IEP minutes — e.g. a 60 MPW student with only one 30-minute session.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {shortfallStudents.map(({ student, required, delivered, excused }) => {
              const covered = delivered + excused;
              return (
                <Link key={student.id} href={`/admin/students/${student.id}`}
                  title={
                    `${delivered} min delivered` +
                    (excused > 0 ? ` · ${excused} min excused (absence or closure)` : "") +
                    ` · ${required} min required` +
                    `\nIEP: ${student.iep_service_minutes || student.service_minutes || "not recorded"}`
                  }
                  className="inline-flex items-center gap-1.5 rounded-md bg-white border border-orange-200 text-orange-900 px-2 py-1 text-[12px] font-medium hover:bg-orange-100 hover:border-orange-300 transition-colors cursor-pointer">
                  {student.name}
                  <span className="tabular-nums text-orange-700/80">
                    {covered}/{required} min
                  </span>
                </Link>
              );
            })}
          </div>
        </div>
      )}

      {consultsDue.length > 0 && (
        <div className="mt-3 bg-indigo-50/50 rounded-xl border border-indigo-200/70 shadow-sm p-4">
          <div className="flex items-center justify-between mb-2 gap-3">
            <p className="text-[12px] font-semibold text-indigo-800">
              Consults due in {monthLabel} ({consultsDue.length})
            </p>
            <p className="text-[10px] text-indigo-700/70">
              Owed a consult this month and haven&apos;t had one yet. Stays here until one is logged.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {consultsDue.map(({ student, lastConsult }) => (
              <Link key={student.id} href={`/admin/students/${student.id}`}
                title={
                  (lastConsult
                    ? `Last consult ${formatLocalDate(lastConsult, { month: "short", day: "numeric", year: "numeric" })}`
                    : "No consult ever logged") +
                  `\nIEP: ${student.iep_service_minutes || student.service_minutes || "not recorded"}`
                }
                className="inline-flex items-center gap-1.5 rounded-md bg-white border border-indigo-200 text-indigo-900 px-2 py-1 text-[12px] font-medium hover:bg-indigo-100 hover:border-indigo-300 transition-colors cursor-pointer">
                {student.name}
                <span className="tabular-nums text-indigo-700/80">
                  {lastConsult
                    ? formatLocalDate(lastConsult, { month: "short", day: "numeric" })
                    : "never"}
                </span>
              </Link>
            ))}
          </div>
        </div>
      )}

      {monthlyShortfall.length > 0 && (
        <div className="mt-3 bg-amber-50/50 rounded-xl border border-amber-200/70 shadow-sm p-4">
          <div className="flex items-center justify-between mb-2 gap-3">
            <p className="text-[12px] font-semibold text-amber-800">
              Monthly minutes so far in {monthLabel} ({monthlyShortfall.length})
            </p>
            <p className="text-[10px] text-amber-700/70">
              Students on monthly (MPM) minutes, counted across the whole month \u2014 early in the month a gap is expected.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {monthlyShortfall.map(({ student, required, delivered, excused }) => {
              const covered = delivered + excused;
              return (
                <Link key={student.id} href={`/admin/students/${student.id}`}
                  title={
                    `${delivered} min delivered this month` +
                    (excused > 0 ? ` \u00b7 ${excused} min excused (absence or closure)` : "") +
                    ` \u00b7 ${required} min required` +
                    `\nIEP: ${student.iep_service_minutes || student.service_minutes || "not recorded"}`
                  }
                  className="inline-flex items-center gap-1.5 rounded-md bg-white border border-amber-200 text-amber-900 px-2 py-1 text-[12px] font-medium hover:bg-amber-100 hover:border-amber-300 transition-colors cursor-pointer">
                  {student.name}
                  <span className="tabular-nums text-amber-700/80">
                    {covered}/{required} min
                  </span>
                </Link>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
