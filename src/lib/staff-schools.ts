import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The schools the signed-in user may file a student under.
 *
 * Staff may add and edit students only at the schools they are assigned to,
 * so offering them the full list would hand them a choice that fails at save
 * with a row-level-security error. Admins get everything.
 *
 * Returns null for "no restriction", so a caller can tell an admin apart
 * from a staff member who happens to have no schools assigned yet -- the
 * latter should see an empty list and be told why, not the whole roster.
 */
export async function allowedSchoolIds(
  supabase: SupabaseClient,
  userId: string,
  isAdmin: boolean
): Promise<string[] | null> {
  if (isAdmin) return null;
  const { data } = await supabase
    .from("staff_schools")
    .select("school_id")
    .eq("profile_id", userId);
  return ((data || []) as { school_id: string }[]).map((r) => r.school_id);
}
