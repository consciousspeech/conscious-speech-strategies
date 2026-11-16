/**
 * One timesheet, printable, reachable by the person whose hours it covers.
 *
 * The same view Payments shows, minus the pay rates: the component never
 * renders them, but fetching them would still ship `internal_rate` to the
 * browser in the page payload, so this route simply does not ask for them.
 *
 * There is no ownership check here because there does not need to be one --
 * row level security on `timesheets` only returns your own rows unless you
 * are an admin, so someone else's id just comes back empty.
 */

import { createServerSupabaseClient } from "@/lib/supabase/server";
import { notFound } from "next/navigation";
import PrintableTimesheet from "../../payments/[id]/PrintableTimesheet";

export default async function StaffTimesheetPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const supabase = await createServerSupabaseClient();

  const { data: timesheet } = await supabase
    .from("timesheets")
    .select("*, profile:profiles!user_id(name)")
    .eq("id", id)
    .maybeSingle();

  if (!timesheet) notFound();

  const { data: timesheetHours } = await supabase
    .from("timesheet_hours")
    .select(
      "hours:hours!hours_id(id, date, hours, description, category, time_in, time_out, school:schools(id, name))"
    )
    .eq("timesheet_id", id);

  const hours = (timesheetHours || [])
    .map((th: { hours: unknown }) => th.hours)
    .filter(Boolean) as {
    id: string;
    date: string;
    hours: number;
    description: string | null;
    category: string | null;
    time_in: string | null;
    time_out: string | null;
    school: { id: string; name: string } | null;
  }[];

  hours.sort((a, b) => a.date.localeCompare(b.date));

  const forPrint = {
    ...timesheet,
    profile: {
      name: (timesheet.profile as { name?: string } | null)?.name || "",
      rate_per_hour: null,
      internal_rate: null,
    },
  };

  return <PrintableTimesheet timesheet={forPrint} hours={hours} />;
}
