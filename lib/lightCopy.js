// Light copies of CBCT scans for the online viewer on phones (Mohamed Said,
// 16-18 Dec 2026).
//
// A phone browser tab gets roughly 1 to 1.5 GB. Opening a full case takes about
// 2 GB (a 140 MB quadrant) and far more for a 350 MB one, so phones crashed.
// The first time a phone opens a case, this builds a copy at half resolution
// in each direction (about 8 times smaller), saves it in Drive and records it;
// later phone opens reuse it. The original is never changed.
//
// The scan is read with ITK (the same library the viewer uses), so the light
// copy keeps exactly the orientation the viewer shows for the original.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Unzip, UnzipInflate } from "fflate";
import { supabaseAdmin } from "./supabaseAdmin";
import { getAccessToken, findOrCreateFolder, createResumableSession } from "./googleDrive";

const LIGHT_FOLDER_NAME = "_Viewer light copies (phones)";
const STALE_MS = 12 * 60 * 1000;
// Below this many voxels a case is already small enough for a phone; it is
// only repacked (one compressed file), not reduced.
const SHRINK_ABOVE_VOXELS = 30e6;

async function driveDownloadToDir(fileId, dir) {
  const token = await getAccessToken();
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) throw new Error(`Drive download failed (${res.status})`);
  const type = res.headers.get("content-type") || "";

  // A bare .dcm file: write it as is.
  const first = [];
  const reader = res.body.getReader();
  const head = await reader.read();
  if (head.done) throw new Error("Empty file");
  first.push(head.value);
  const isZip = head.value[0] === 0x50 && head.value[1] === 0x4b;
  const names = [];

  if (!isZip) {
    const p = path.join(dir, "00000.dcm");
    const ws = fs.createWriteStream(p);
    ws.write(head.value);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!ws.write(value)) await new Promise((r) => ws.once("drain", r));
    }
    await new Promise((r, j) => ws.end((e) => (e ? j(e) : r())));
    names.push(p);
    return names;
  }

  // A zip: unpack it while it downloads, straight to disk, so neither the zip
  // nor the slices sit in memory. Only DICOM entries are kept (.dcm, or no
  // extension); Romexis adds .txt and .xml files.
  const pending = [];
  const uz = new Unzip();
  uz.register(UnzipInflate);
  uz.onfile = (f) => {
    const base = f.name.split("/").pop() || "";
    const keep = base && (/\.dcm$/i.test(base) || !/\.[a-z0-9]{2,4}$/i.test(base)) && !f.name.endsWith("/");
    if (!keep) return;
    const p = path.join(dir, String(names.length).padStart(5, "0") + ".dcm");
    names.push(p);
    const ws = fs.createWriteStream(p);
    pending.push(new Promise((resolve, reject) => {
      f.ondata = (err, chunk, final) => {
        if (err) return reject(err);
        ws.write(chunk);
        if (final) ws.end(resolve);
      };
    }));
    f.start();
  };
  uz.push(head.value);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    uz.push(value);
  }
  uz.push(new Uint8Array(0), true);
  await Promise.all(pending);
  void type;
  return names;
}

async function uploadToDrive(folderId, name, filePath) {
  const size = fs.statSync(filePath).size;
  const sessionUrl = await createResumableSession(folderId, name, "application/octet-stream", size, null);
  const res = await fetch(sessionUrl, {
    method: "PUT",
    headers: { "Content-Length": String(size) },
    body: fs.readFileSync(filePath),
  });
  if (!res.ok) throw new Error(`Drive upload failed (${res.status})`);
  const json = await res.json();
  return { id: json.id, size };
}

async function build(sourceFileId) {
  const { readImageDicomFileSeriesNode } = await import("@itk-wasm/dicom");
  const { downsampleBinShrinkNode } = await import("@itk-wasm/downsample");
  const { nrrdWriteImageNode } = await import("@itk-wasm/image-io");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "light-"));
  try {
    const names = await driveDownloadToDir(sourceFileId, dir);
    if (!names.length) throw new Error("No DICOM files found in this file.");
    let { outputImage: image } = await readImageDicomFileSeriesNode({ inputImages: names, singleSortedSeries: false });
    for (const n of names) fs.rmSync(n, { force: true });
    const [x, y, z = 1] = image.size;
    if (x * y * z > SHRINK_ABOVE_VOXELS && z > 1) {
      ({ downsampled: image } = await downsampleBinShrinkNode(image, { shrinkFactors: [2, 2, 2] }));
    }
    const out = path.join(dir, "light.nrrd");
    await nrrdWriteImageNode(image, out, { useCompression: true });
    image = null;
    const root = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID;
    const folderId = await findOrCreateFolder(LIGHT_FOLDER_NAME, root);
    return await uploadToDrive(folderId, `${sourceFileId}.nrrd`, out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Returns the Drive id of the light copy, building it first if needed. Several
// phones opening the same new case at once share one build: the first claims
// the row, the others wait for it.
export async function ensureLightCopy(sourceFileId) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { data: row } = await supabaseAdmin
      .from("viewer_light_copies").select("*").eq("source_file_id", sourceFileId).maybeSingle();
    if (row?.status === "ready" && row.light_file_id) return row.light_file_id;
    const stale = row && Date.now() - new Date(row.updated_at).getTime() > STALE_MS;
    if (row && (row.status === "failed" || stale)) {
      await supabaseAdmin.from("viewer_light_copies").delete().eq("source_file_id", sourceFileId).eq("updated_at", row.updated_at);
      continue;
    }
    if (!row) {
      const { error } = await supabaseAdmin.from("viewer_light_copies").insert({ source_file_id: sourceFileId, status: "building" });
      if (!error) {
        try {
          const { id, size } = await build(sourceFileId);
          await supabaseAdmin.from("viewer_light_copies")
            .update({ status: "ready", light_file_id: id, size_bytes: size, updated_at: new Date().toISOString() })
            .eq("source_file_id", sourceFileId);
          return id;
        } catch (e) {
          await supabaseAdmin.from("viewer_light_copies")
            .update({ status: "failed", error: String(e?.message || e).slice(0, 500), updated_at: new Date().toISOString() })
            .eq("source_file_id", sourceFileId);
          throw e;
        }
      }
      if (error.code !== "23505") throw new Error(error.message);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("Timed out waiting for the light copy.");
}
