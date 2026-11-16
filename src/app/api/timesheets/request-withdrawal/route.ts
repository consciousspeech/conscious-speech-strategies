// POST /api/timesheets/request-withdrawal
//
// A staff member asking for one of their own submitted timesheets to be
// withdrawn. It raises a flag for the admin and changes nothing else -- the
// timesheet keeps its status, its hours and its place in Payments until an
// admin acts on it.
//
// This exists as a server route rather than a direct update because staff
// have no update rights on `timesheets` at all. Row level security can say
// WHICH rows you may write, not WHICH COLUMNS, so a policy permissive enough
// to let someone flag their own timesheet would also let them set its status
// to "approved". The service role writes the two withdrawal columns here,
// after the server has checked ownership itself.
//
//   POST ──▶ signed in? ──▶ own this timesheet? ──▶ still open? ──▶ flag it
//              [no → 401]     [no → 404]            [no → 409]

import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { createClient } from "@supabase/supabase-js";

function createServiceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Missing SUPABASE_SERVICE_ROLE_KEY");
  }
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export async function POST(req: NextRequest) {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { timesheet_id?: string; reason?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const timesheetId = (body.timesheet_id || "").trim();
  const reason = (body.reason || "").trim();

  if (!timesheetId) {
    return NextResponse.json({ error: "timesheet_id is required" }, { status: 400 });
  }
  if (!reason) {
    return NextResponse.json(
      { error: "Please say why you want it withdrawn." },
      { status: 400 }
    );
  }
  if (reason.length > 500) {
    return NextResponse.json(
      { error: "Please keep the reason under 500 characters." },
      { status: 400 }
    );
  }

  // Read through the caller's own session, so RLS decides what they can see.
  // Someone asking about a timesheet that is not theirs gets the same answer
  // as one asking about a timesheet that does not exist.
  const { data: timesheet } = await supabase
    .from("timesheets")
    .select("id, user_id, submitted_by, withdrawal_requested_at")
    .eq("id", timesheetId)
    .maybeSingle();

  if (!timesheet || timesheet.user_id !== user.id) {
    return NextResponse.json({ error: "Timesheet not found" }, { status: 404 });
  }

  // A timesheet an admin submitted on this person's behalf is not theirs to
  // withdraw, and is not shown to them in the first place.
  if (timesheet.submitted_by !== user.id) {
    return NextResponse.json({ error: "Timesheet not found" }, { status: 404 });
  }

  if (timesheet.withdrawal_requested_at) {
    return NextResponse.json(
      { error: "You have already asked for this one to be withdrawn." },
      { status: 409 }
    );
  }

  let serviceClient;
  try {
    serviceClient = createServiceClient();
  } catch (err) {
    console.error("[request-withdrawal] Service client error:", err);
    return NextResponse.json(
      { error: "Server configuration error — contact administrator" },
      { status: 500 }
    );
  }

  const { error } = await serviceClient
    .from("timesheets")
    .update({
      withdrawal_requested_at: new Date().toISOString(),
      withdrawal_reason: reason,
    })
    .eq("id", timesheetId)
    // Re-stated on the write itself, so the row this lands on is the same one
    // the ownership check passed.
    .eq("user_id", user.id);

  if (error) {
    console.error("[request-withdrawal] Update failed:", error.message);
    return NextResponse.json({ error: "Could not send the request" }, { status: 500 });
  }

  return NextResponse.json({ success: true });
}
