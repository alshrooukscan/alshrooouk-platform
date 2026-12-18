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

// A whole case in one big multi-frame file (Romexis exports, 350 MB and more)
// needs about 2.5 GB through ITK, more than the server has. Instead: ITK reads
// the geometry from a miniature of the file (same header, two frames), then
// the frames are averaged 2x2x2 straight from disk, two at a time. The result
// is identical to ITK's own BinShrink, voxel for voxel (checked on NABELA's
// case, 18 Dec 2026), at about 250 MB.
async function shrinkBigMultiframe(src, out) {
  const { gdcmReadImageNode, nrrdWriteImageNode } = await import("@itk-wasm/image-io");
  const { readDicomTagsNode } = await import("@itk-wasm/dicom");
  const size = fs.statSync(src).size;
  const fd = fs.openSync(src, "r");
  try {
    const headLen = Math.min(size, 4 << 20);
    const headBuf = Buffer.alloc(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    const pixTag = headBuf.lastIndexOf(Buffer.from([0xe0, 0x7f, 0x10, 0x00]));
    const nfTag = headBuf.indexOf(Buffer.from([0x28, 0x00, 0x08, 0x00, 0x49, 0x53]));
    if (pixTag < 0 || nfTag < 0) return false;
    const vr = headBuf.toString("latin1", pixTag + 4, pixTag + 6);
    const longVr = vr === "OW" || vr === "OB";
    const pixStart = pixTag + (longVr ? 12 : 8);
    const pixLen = longVr ? headBuf.readUInt32LE(pixTag + 8) : headBuf.readUInt32LE(pixTag + 4);
    if (pixLen === 0xffffffff) return false; // compressed (encapsulated) pixels
    const nfLen = headBuf.readUInt16LE(nfTag + 6);
    const nz = parseInt(headBuf.toString("latin1", nfTag + 8, nfTag + 8 + nfLen), 10);
    if (!(nz > 2)) return false;
    const frameBytes = Math.round(pixLen / nz);

    const mini = Buffer.alloc(pixStart + 2 * frameBytes);
    headBuf.copy(mini, 0, 0, pixStart);
    Buffer.from("2".padEnd(nfLen, " "), "latin1").copy(mini, nfTag + 8);
    mini.writeUInt32LE(2 * frameBytes, pixTag + (longVr ? 8 : 4));
    fs.readSync(fd, mini, pixStart, 2 * frameBytes, pixStart);
    const miniPath = src + ".mini.dcm";
    fs.writeFileSync(miniPath, mini);
    const { image: info } = await gdcmReadImageNode(miniPath, { informationOnly: true });
    const { tags } = await readDicomTagsNode(miniPath, { tagsToRead: { tags: ["0028|1052", "0028|1053", "0028|0103", "0028|0100", "0028|1050", "0028|1051"] } });
    fs.rmSync(miniPath, { force: true });
    const tg = Object.fromEntries(tags.map(([k, v]) => [k, String(v).trim()]));
    if (tg["0028|0100"] && tg["0028|0100"] !== "16") return false;
    const intercept = Number(tg["0028|1052"] || 0);
    const slope = Number(tg["0028|1053"] || 1);
    const signed = tg["0028|0103"] === "1";
    const [nx, ny] = info.size;
    if (nx * ny * 2 !== frameBytes) return false;

    const ox = Math.floor(nx / 2), oy = Math.floor(ny / 2), oz = Math.floor(nz / 2);
    const outArr = new Int16Array(ox * oy * oz);
    const a = Buffer.alloc(frameBytes), b = Buffer.alloc(frameBytes);
    const T = signed ? Int16Array : Uint16Array;
    for (let z = 0; z < oz; z++) {
      fs.readSync(fd, a, 0, frameBytes, pixStart + 2 * z * frameBytes);
      fs.readSync(fd, b, 0, frameBytes, pixStart + (2 * z + 1) * frameBytes);
      const A = new T(a.buffer, a.byteOffset, nx * ny), B = new T(b.buffer, b.byteOffset, nx * ny);
      for (let y = 0; y < oy; y++) {
        const r0 = 2 * y * nx, r1 = r0 + nx, o = z * ox * oy + y * ox;
        for (let x = 0; x < ox; x++) {
          const i = r0 + 2 * x, j = r1 + 2 * x;
          const avg = (A[i] + A[i + 1] + A[j] + A[j + 1] + B[i] + B[i + 1] + B[j] + B[j + 1]) / 8;
          outArr[o + x] = Math.round(avg * slope + intercept);
        }
      }
    }
    // The ITK series reader's geometry: GDCM reports a negative z spacing for
    // descending frames, which ITK turns into a flipped direction. Then
    // BinShrink's half-voxel origin shift.
    const sp = info.spacing.map(Math.abs);
    const dir = Array.from(info.direction);
    if (info.spacing[2] < 0) { dir[6] = -dir[6]; dir[7] = -dir[7]; dir[8] = -dir[8]; }
    const origin = info.origin.slice();
    for (let d = 0; d < 3; d++) for (let r = 0; r < 3; r++) origin[r] += dir[r * 3 + d] * sp[d] * 0.5;
    const image = {
      imageType: { dimension: 3, componentType: "int16", pixelType: "Scalar", components: 1 },
      name: "light", origin, spacing: sp.map((v) => v * 2), direction: new Float64Array(dir),
      size: [ox, oy, oz], data: outArr, metadata: new Map(),
    };
    await nrrdWriteImageNode(image, out, { useCompression: true });
    return { window: windowFromTags(tags) };
  } finally {
    fs.closeSync(fd);
  }
}

async function build(sourceFileId) {
  const { readImageDicomFileSeriesNode } = await import("@itk-wasm/dicom");
  const { downsampleBinShrinkNode } = await import("@itk-wasm/downsample");
  const { nrrdWriteImageNode } = await import("@itk-wasm/image-io");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "light-"));
  try {
    const names = await driveDownloadToDir(sourceFileId, dir);
    if (!names.length) throw new Error("No DICOM files found in this file.");
    const out = path.join(dir, "light.nrrd");
    const root = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID;
    const save = async (window) => {
      const folderId = await findOrCreateFolder(LIGHT_FOLDER_NAME, root);
      const up = await uploadToDrive(folderId, `${sourceFileId}.v${LIGHT_VERSION}.nrrd`, out);
      return { ...up, window };
    };
    if (names.length === 1 && fs.statSync(names[0]).size > 80e6) {
      const big = await shrinkBigMultiframe(names[0], out);
      if (big) { fs.rmSync(names[0], { force: true }); return await save(big.window); }
    }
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
