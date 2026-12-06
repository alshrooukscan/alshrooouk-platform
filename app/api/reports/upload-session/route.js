import { NextResponse } from "next/server";
import { requireStaff } from "../../../../lib/requireStaff";
import { ensureReportFolder, ensurePatientFolder, ensureVisitFolder, ensureVisitTypeFolder, buildStandardFileName } from "../../../../lib/folderProvisioning";
import { createResumableSession } from "../../../../lib/googleDrive";
import { supabaseAdmin } from "../../../../lib/supabaseAdmin";

export async function POST(req) {
  const staff = await requireStaff(req);
  if (!staff) {
    return NextResponse.json({ error: "Sign in as staff to upload files." }, { status: 401 });
  }
  try {
    const { reportId, fileName, mimeType, sizeBytes } = await req.json();
    if (!reportId || !fileName || !sizeBytes) {
      return NextResponse.json({ error: "reportId, fileName, and sizeBytes are required" }, { status: 400 });
    }
    const { data: report } = await supabaseAdmin.from("reports").select("id, patient_id, visit_id").eq("id", reportId).single();
    if (!report) return NextResponse.json({ error: "Report not found" }, { status: 404 });
    // A report for one of our own patients belongs in that patient's case
    // folder ([patient]/Visit_.../Reports), named like every other patient
    // file. It used to go to a separate report folder that nobody could find
    // from the patient page (Mohamed Said, 6 Dec 2026). Client reports with no
    // patient keep their client folder.
    let folderId;
    let driveName = fileName;
    if (report.patient_id && report.visit_id) {
      const patientFolderId = await ensurePatientFolder(report.patient_id);
      const visitFolderId = await ensureVisitFolder(patientFolderId, report.visit_id);
      folderId = await ensureVisitTypeFolder(visitFolderId, report.visit_id, "report");
      const { data: visit } = await supabaseAdmin.from("visits").select("exam_date").eq("id", report.visit_id).maybeSingle();
      driveName = await buildStandardFileName(report.patient_id, visit?.exam_date, "report", fileName);
    } else {
      folderId = await ensureReportFolder(reportId);
    }
    const sessionUrl = await createResumableSession(folderId, driveName, mimeType || "application/octet-stream", sizeBytes, req.headers.get("origin"));
    return NextResponse.json({ sessionUrl, folderId, fileName: driveName });
  } catch (e) {
    return NextResponse.json({ error: e.message || "Could not start upload" }, { status: 500 });
  }
}
