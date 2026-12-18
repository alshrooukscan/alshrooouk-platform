import { NextResponse } from "next/server";
import { supabaseAdmin } from "../../../../../../lib/supabaseAdmin";
import { getAccessToken } from "../../../../../../lib/googleDrive";
import { ensureLightCopy } from "../../../../../../lib/lightCopy";

// The online viewer on a phone opens this instead of the original scan: a copy
// at half resolution that fits in a phone's memory (Mohamed Said, 16-18 Dec
// 2026). The first phone open of a case builds it (up to about a minute for a
// big case); later opens stream the saved copy. Same access rule as the
// original's link: only files registered to a patient.
export const dynamic = "force-dynamic";
// Next caches fetch() responses made from GET handlers, including the database
// reads inside ensureLightCopy. The first "no copy yet" answer was replayed to
// every later request, which then waited forever for a copy that was already
// built. Never cache here.
export const fetchCache = "force-no-store";
export const revalidate = 0;
export const maxDuration = 800;

export async function GET(req, { params }) {
  const fileId = params?.fileId;
  if (!fileId) return NextResponse.json({ error: "File id is required" }, { status: 400 });

  const { data: registered } = await supabaseAdmin
    .from("patient_files").select("drive_file_id, file_type").eq("drive_file_id", fileId).maybeSingle();
  if (!registered) return NextResponse.json({ error: "File not found" }, { status: 404 });

  let lightId, copy;
  try {
    copy = await ensureLightCopy(fileId);
    lightId = copy.light_file_id;
  } catch (e) {
    return NextResponse.json({ error: `Could not prepare this scan for a phone: ${e.message}` }, { status: 500 });
  }

  const token = await getAccessToken();
  const upstream = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(lightId)}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!upstream.ok) {
    // The saved copy is gone (deleted in Drive): forget it so the next open rebuilds.
    await supabaseAdmin.from("viewer_light_copies").delete().eq("source_file_id", fileId);
    return NextResponse.json({ error: "The light copy was missing. Please open the scan again." }, { status: 502 });
  }
  const headers = new Headers();
  headers.set("Content-Type", "application/octet-stream");
  headers.set("X-Content-Type-Options", "nosniff");
  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  // Vercel drops Content-Length when streaming; the viewer reads this for its percentage.
  const size = len || (copy.size_bytes ? String(copy.size_bytes) : null);
  if (size) headers.set("X-Content-Length", size);
  // The scanner's own brightness/contrast; the viewer applies it on open.
  if (copy.window_width > 0) headers.set("X-ShScan-Window", `${copy.window_width},${copy.window_level}`);
  headers.set("Content-Disposition", 'attachment; filename="scan.nrrd"');
  headers.set("Cache-Control", "private, max-age=300");
  return new NextResponse(upstream.body, { status: 200, headers });
}
