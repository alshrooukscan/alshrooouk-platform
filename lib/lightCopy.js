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
import { BigFrameShrinker } from "./lightShrink";

const LIGHT_FOLDER_NAME = "_Viewer light copies (phones)";
const STALE_MS = 4 * 60 * 1000;
// The most points a phone opens comfortably: NABELA's light copy (289 x 289 x
// 260, about 22 million) opened on Mohamed's iPhone. v1 halved every case; v2
// reduces only as far as needed to get under this, so quadrants keep far more
// detail (Reham: 0.28 mm instead of 0.38 mm). Copies made by an older recipe
// are rebuilt on their next phone open.
const TARGET_VOXELS = 22e6;
const LIGHT_VERSION = 2;

function windowFromTags(tags) {
  const tg = Object.fromEntries(tags.map(([k, v]) => [k, String(v).trim()]));
  const first = (v) => Number(String(v || "").split("\\")[0]);
  const width = first(tg["0028|1051"]), level = first(tg["0028|1050"]);
  return width > 0 ? { width, level } : null;
}

// Above this a single DICOM file is not kept on disk: it goes only through
// the streaming shrinker (see lightShrink.js).
const BIG_FILE_BYTES = 80e6;

// Downloads the scan from Drive. Each DICOM file is written to disk and, at the
// same time, fed to a streaming shrinker. A file that grows past BIG_FILE_BYTES
// is dropped from disk and handled by its shrinker alone. Returns the small
// files on disk and, if there was one, the big file's shrinker.
async function driveDownloadToDir(fileId, dir) {
  const token = await getAccessToken();
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) throw new Error(`Drive download failed (${res.status})`);
  const reader = res.body.getReader();
  const names = [];
  let big = null;
  const pending = [];

  const openEntry = () => {
    const p = path.join(dir, String(names.length).padStart(5, "0") + ".dcm");
    const entry = { path: p, ws: fs.createWriteStream(p), bytes: 0, shrinker: new BigFrameShrinker(p + ".mini", TARGET_VOXELS), big: false };
    names.push(entry);
    return entry;
  };
  const feed = (entry, chunk) => {
    entry.bytes += chunk.length;
    entry.shrinker.push(chunk);
    if (!entry.big && entry.bytes > BIG_FILE_BYTES) {
      entry.big = true;
      big = entry.shrinker;
      // Stop writing it to disk; queued writes may still fail, which is fine.
      entry.ws.on("error", () => {});
      entry.ws.destroy();
      entry.ws.once("close", () => fs.rmSync(entry.path, { force: true }));
    }
    if (!entry.big) entry.ws.write(chunk);
  };
  const closeEntry = (entry) => {
    if (entry.big) return Promise.resolve();
    return new Promise((r, j) => entry.ws.end((e) => (e ? j(e) : r())));
  };

  const head = await reader.read();
  if (head.done) throw new Error("Empty file");
  const isZip = head.value[0] === 0x50 && head.value[1] === 0x4b;

  if (!isZip) {
    const entry = openEntry();
    feed(entry, head.value);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      feed(entry, value);
    }
    await closeEntry(entry);
  } else {
    // Only DICOM entries (.dcm, or no extension); Romexis adds .txt and .xml.
    const uz = new Unzip();
    uz.register(UnzipInflate);
    uz.onfile = (f) => {
      const base = f.name.split("/").pop() || "";
      const keep = base && (/\.dcm$/i.test(base) || !/\.[a-z0-9]{2,4}$/i.test(base)) && !f.name.endsWith("/");
      if (!keep) return;
      const entry = openEntry();
      pending.push(new Promise((resolve, reject) => {
        f.ondata = (err, chunk, final) => {
          if (err) return reject(err);
          feed(entry, chunk);
          if (final) closeEntry(entry).then(resolve, reject);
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
  }
  return { names: names.filter((e) => !e.big).map((e) => e.path), big };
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
    const { names, big } = await driveDownloadToDir(sourceFileId, dir);
    const out = path.join(dir, "light.nrrd");
    const root = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID;
    const save = async (window) => {
      const folderId = await findOrCreateFolder(LIGHT_FOLDER_NAME, root);
      const up = await uploadToDrive(folderId, `${sourceFileId}.v${LIGHT_VERSION}.nrrd`, out);
      return { ...up, window };
    };
    if (big) {
      const r = await big.finish(out);
      return await save(r.window);
    }
    if (!names.length) throw new Error("No DICOM files found in this file.");
    const { readDicomTagsNode } = await import("@itk-wasm/dicom");
    const { tags } = await readDicomTagsNode(names[0], { tagsToRead: { tags: ["0028|1050", "0028|1051"] } }).catch(() => ({ tags: [] }));
    const window = windowFromTags(tags);
    let { outputImage: image } = await readImageDicomFileSeriesNode({ inputImages: names, singleSortedSeries: false });
    for (const n of names) fs.rmSync(n, { force: true });
    const [x, y, z = 1] = image.size;
    const voxels = x * y * z;
    if (z > 1 && voxels > TARGET_VOXELS) {
      const f = Math.cbrt(voxels / TARGET_VOXELS);
      if (f >= 1.9) {
        ({ downsampled: image } = await downsampleBinShrinkNode(image, { shrinkFactors: [2, 2, 2] }));
      } else {
        // Smaller than half: resample to the size that just fits, keeping the
        // same physical extent (centres of the new voxels shift half a step).
        const { resampleNode } = await import("@itk-wasm/downsample");
        const size = image.size.map((n) => Math.max(1, Math.floor(n / f)));
        const spacing = image.spacing.map((sp, i) => (sp * image.size[i]) / size[i]);
        const dir = Array.from(image.direction);
        const origin = image.origin.slice();
        for (let d = 0; d < 3; d++) for (let r = 0; r < 3; r++) origin[r] += dir[r * 3 + d] * (spacing[d] - image.spacing[d]) / 2;
        ({ output: image } = await resampleNode(image, { size, outputSpacing: spacing, outputOrigin: origin, outputDirection: dir, interpolator: "linear" }));
      }
    }
    await nrrdWriteImageNode(image, out, { useCompression: true });
    image = null;
    return await save(window);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Returns the light copy record (Drive id, size, window), building it first if needed. Several
// phones opening the same new case at once share one build: the first claims
// the row, the others wait for it.
export async function ensureLightCopy(sourceFileId) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { data: row } = await supabaseAdmin
      .from("viewer_light_copies").select("*").eq("source_file_id", sourceFileId).maybeSingle();
    if (row?.status === "ready" && row.light_file_id && row.version >= LIGHT_VERSION) return row;
    const stale = row && Date.now() - new Date(row.updated_at).getTime() > STALE_MS;
    const outdated = row?.status === "ready" && row.version < LIGHT_VERSION;
    if (row && (row.status === "failed" || stale || outdated)) {
      await supabaseAdmin.from("viewer_light_copies").delete().eq("source_file_id", sourceFileId).eq("updated_at", row.updated_at);
      continue;
    }
    if (!row) {
      const { error } = await supabaseAdmin.from("viewer_light_copies").insert({ source_file_id: sourceFileId, status: "building" });
      if (!error) {
        try {
          const { id, size, window } = await build(sourceFileId);
          const done = {
            status: "ready", light_file_id: id, size_bytes: size, version: LIGHT_VERSION,
            window_width: window?.width ?? null, window_level: window?.level ?? null,
            updated_at: new Date().toISOString(),
          };
          await supabaseAdmin.from("viewer_light_copies").update(done).eq("source_file_id", sourceFileId);
          return { source_file_id: sourceFileId, ...done };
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
