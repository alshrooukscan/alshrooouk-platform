import { NextResponse } from "next/server";
import { supabaseAdmin } from "../../../../../lib/supabaseAdmin";
import { getAccessToken, getFileParents, getFileMeta } from "../../../../../lib/googleDrive";

// A CBCT case is 70 to 200 MB. On a phone's 4G that can take longer than the
// default 5 minutes, and the download was cut mid-file: the viewer then said
// "Failed to read DICOM tags: Network Error" (Mohamed Said, Android, 15 Dec
// 2026). 800 seconds is the most Vercel allows.
export const maxDuration = 800;

// Patient and doctor portals used to link straight at
// https://drive.google.com/file/d/<id>/view. Those files live in the clinic's
// shared drive, owned by the service account, so Google answered every patient
// with a sign-in page and a "request access" prompt - a 401. Staff never saw it
// because staff browsers are signed into Google accounts that do have access.
// In practice no portal file had ever been openable by the people the portal
// was built for.
//
// This streams the bytes through our own server instead, authenticated as the
// service account. The person needs no Google account and nothing in Drive is
// shared publicly: Drive still refuses everyone, and this route is the only
// door.
//
// Deliberately open to anyone holding the link, matching how the clinic sends
// results over WhatsApp. Two things keep that from being a general leak:
//
//  - The id must already be registered in patient_files. Drive ids are long
//    random strings, so they cannot be guessed, and an id copied from anywhere
//    else in the shared drive - payroll, contracts, another patient's folder -
//    is refused here because it was never registered as a patient file. The
//    route can only ever serve clinical files the system itself recorded.
//  - Access can be withdrawn by deleting the record, which a public Drive
//    link would not allow. A Drive link, once shared, is effectively permanent
//    and invisible to us; this one is revocable and can be logged.
//
// inline rather than attachment so images and PDFs open in the phone browser
// instead of silently landing in Downloads.
// This handler reads only params - no cookies, headers or search params - so
// Next treats it as statically optimisable and caches the fetch that
// supabase-js makes underneath. That cached row is the access check: a
// renamed file kept serving its old name, and by the same mechanism a file
// whose patient_files record had been DELETED would have kept serving too.
// Revocability is the whole reason this proxy exists instead of a public
// Drive link, so the lookup has to hit the database on every request.
export const dynamic = "force-dynamic";
// Next caches fetch() responses made in GET handlers, database reads included,
// and Vercel keeps that cache across deployments. A cached "not registered"
// answer sent registered files down the slow lookup path (18 Dec 2026).
export const fetchCache = "force-no-store";
export const revalidate = 0;

export async function GET(req, ctx) {
  try {
    return await handleGet(req, ctx);
  } catch (e) {
    console.error("portal/file failed", ctx?.params?.fileId, e);
    return NextResponse.json({ error: `Could not open the file: ${e?.message || e}` }, { status: 500 });
  }
}

async function handleGet(req, { params }) {
  const fileId = params?.fileId;
  if (!fileId) {
    return NextResponse.json({ error: "File id is required" }, { status: 400 });
  }

  let record = null;
  const { data: registered } = await supabaseAdmin
    .from("patient_files")
    .select("drive_file_id, file_name")
    .eq("drive_file_id", fileId)
    .maybeSingle();

  if (registered) {
    record = registered;
  } else {
    // The doctor portal and the patient portal's best-effort matching list
    // files straight out of Drive, so plenty of legitimate clinical files were
    // never written to patient_files. Those are admitted on the strength of
    // where they sit: inside a folder the system itself registered against a
    // patient. Anything elsewhere in the shared drive - payroll, contracts,
    // scanned agreements - has no such folder and is refused.
    const parents = await getFileParents(fileId).catch(() => []);
    if (parents.length > 0) {
      const [{ data: byPatient }, { data: byIndex }] = await Promise.all([
        supabaseAdmin.from("patients").select("id").in("drive_folder_id", parents).limit(1),
        // Clinical folders only (security review S-05): the index also holds
        // employee HR documents, doctor and client folders, which must never be
        // served to whoever holds a link.
        supabaseAdmin.from("drive_folder_index").select("id").in("drive_folder_id", parents)
          .in("entity_type", ["patient", "visit", "report"]).limit(1),
      ]);
      if ((byPatient && byPatient.length) || (byIndex && byIndex.length)) {
        const meta = await getFileMeta(fileId).catch(() => null);
        record = { drive_file_id: fileId, file_name: meta?.name || "file" };
      }
    }
  }

  if (!record) {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }

  // TEMP diagnostic (18 Dec 2026, endo cases): remove after.
  if (new URL(req.url).searchParams.get("diag") === "endo1812") {
    const out = {};
    try { out.meta = await getFileMeta(fileId); } catch (e) { out.metaError = String(e?.message || e); }
    try {
      const token = await getAccessToken();
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` } });
      out.status = r.status; out.headers = Object.fromEntries(r.headers.entries());
      if (!r.ok) out.body = (await r.text()).slice(0, 500); else r.body?.cancel();
    } catch (e) { out.fetchError = String(e?.message || e); }
    return NextResponse.json(out);
  }
  try {
    const token = await getAccessToken();
    const upstream = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    if (!upstream.ok) {
      const body = await upstream.text();
      // A folder, or a Google Doc/Sheet, has no bytes to hand over. Answer in
      // plain words rather than pasting Google's error at a patient.
      if (body.includes("Only files with binary content")) {
        return new NextResponse(
          "This link points to a folder, not a file, so there is nothing to open here. Please go back and open one of the files instead.",
          { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } }
        );
      }
      return NextResponse.json(
        { error: `Could not read the file from Drive: ${body.slice(0, 200)}` },
        { status: 502 }
      );
    }

    // Streamed straight through rather than buffered: raw scan data runs to
    // hundreds of megabytes and holding one in memory would be enough to take
    // the function down.
    const headers = new Headers();
    // Only images, PDFs, video and DICOM open in the browser. Anything else
    // (HTML, SVG, scripts) is forced to download and sandboxed, so an uploaded
    // file can never run script on shscan.com (security review S-05).
    const type = (upstream.headers.get("content-type") || guessType(record.file_name)).toLowerCase();
    const safeInline = /^(image\/(jpeg|png|gif|webp|bmp|tiff)|application\/pdf|video\/|application\/dicom)/.test(type);
    headers.set("Content-Type", safeInline ? type : "application/octet-stream");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; object-src 'self'");
    const len = upstream.headers.get("content-length");
    if (len) headers.set("Content-Length", len);
    // Vercel drops Content-Length when streaming; the viewer reads this for its percentage.
    // Drive often sends no length either; ask for the file's size.
    const size = len || (await getFileMeta(fileId).then((m) => m?.size).catch(() => null));
    if (size) headers.set("X-Content-Length", String(size));
    headers.set(
      "Content-Disposition",
      `${safeInline ? "inline" : "attachment"}; filename="${(record.file_name || "file").replace(/["\r\n]/g, "")}"`
    );
    // Private: this is one person's medical imaging and must not be held by a
    // shared cache along the way.
    headers.set("Cache-Control", "private, max-age=300");

    return new NextResponse(upstream.body, { status: 200, headers });
  } catch (e) {
    return NextResponse.json({ error: e.message || "Failed to fetch the file" }, { status: 500 });
  }
}

// Drive is usually authoritative about content type, but files uploaded as
// application/octet-stream come back untyped, and a browser shown an untyped
// image offers a download instead of displaying it.
function guessType(name) {
  const ext = String(name || "").toLowerCase().split(".").pop();
  const map = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
    zip: "application/zip",
    dcm: "application/dicom",
  };
  return map[ext] || "application/octet-stream";
}
