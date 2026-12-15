"use client";

import VerifyPill from "../../../../components/VerifyPill";
import { uploadFileToDrive } from "../../../../lib/uploadToDrive";
import { Fragment, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { supabase } from "../../../../lib/supabase";
import { formatPhone } from "../../../../lib/formatPhone";
import { theme } from "../../../../lib/theme";
import { formatMoney, formatVisitDate, formatVisitDateTime, doctorLabel } from "../../../../lib/format";
import {
  customerWhatsAppLink, scanWhatsAppLink, buildCustomerMessage, buildScanMessage,
  portalLinkWhatsAppLink, buildPortalLinkMessage, redactPasswords,
  patientReportWhatsAppLink, buildPatientReportMessage,
  patientInvoiceWhatsAppLink, buildPatientInvoiceMessage,
  patientRawDataWhatsAppLink, buildPatientRawDataMessage,
  directWhatsAppLink,
  doctorReportWhatsAppLink, buildDoctorReportMessage,
  doctorPortalLinkWhatsAppLink, buildDoctorPortalLinkMessage2 as buildDoctorPortalLinkMessage,
  doctorVisitInvoiceWhatsAppLink, buildDoctorVisitInvoiceMessage,
  doctorRawDataWhatsAppLink, buildDoctorRawDataMessage,
} from "../../../../lib/whatsapp";
import WhatsAppDropdown from "../../../../components/WhatsAppDropdown";
import { usePermissions } from "../../../../lib/usePermissions";
import { verifyPaymentSoon } from "../../../../lib/paymobClient";
import { logActivity } from "../../../../lib/activityLog";
import PortalAccessCard from "../../../../components/PortalAccessCard";
import DeleteEntityButton from "../../../../components/DeleteEntityButton";
import { resolveUniqueUsername, resolvePatientUsername } from "../../../../lib/uniqueUsername";
import { syncPatientLastVisitDate } from "../../../../lib/syncPatientLastVisitDate";
import { APP_URL } from "../../../../lib/appUrl";
import { useT, tx, Ltr, dateLocale } from "../../../../lib/i18n";
import ViewOnlineLink from "../../../../components/ViewOnlineLink";

const CATEGORY_LABELS = { "2d": "2D", "3d": "3D", bundle: "Bundle", misc: "Misc" };
const CATEGORY_ORDER = ["2d", "3d", "bundle", "misc"];
const DISCOUNT_REASONS = ["Referred Patient", "Doctor / Doctor Relative", "Approved by Management", "Workers / Workers Relatives", "People in Need", "Insurance", "Other"];
const PAYMENT_METHODS = ["Cash", "Visa", "InstaPay", "Wallet"];

// Visits store scan types as plain name strings, not exam_type ids, so the edit
// form has to match those names back to the current exam_types list. Exact
// string matching silently failed on ~17% of visits over trivial differences -
// "Endo one tooth" vs "Endo One Tooth", "+Ceph" vs "+ Ceph" - leaving the scan
// checkboxes blank and the amount recalculating from zero. Normalizing case,
// whitespace and punctuation before comparing recovers those.
function normalizeScanName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export default function PatientProfilePage() {
  const { t, tCode, isAr } = useT();
  const { id } = useParams();
  const router = useRouter();
  const [patient, setPatient] = useState(null);
  const [visits, setVisits] = useState([]);
  const [visitFolders, setVisitFolders] = useState({});
  const [sameMobile, setSameMobile] = useState([]);
  // One row per visit per DICOM gateway checkpoint reached, e.g.
  // { [visitId]: { worklist_created: "2026-...", study_received: "2026-...", study_matched: "2026-..." } }.
  // Only visits actually going through the CBCT gateway (dicom_worklist_status
  // set) ever have an entry here - everything else is undefined, which is
  // exactly what hides the gateway row for a visit that never used it.
  const [gatewayLog, setGatewayLog] = useState({});
  const [credentials, setCredentials] = useState(null);
  const [loading, setLoading] = useState(true);
  const [files, setFiles] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [showAddScan, setShowAddScan] = useState(false);
  const [fixMethodFor, setFixMethodFor] = useState(null);
  // A visit named in the address bar, so links from elsewhere - a card review,
  // a WhatsApp follow-up - can point at one visit rather than the whole record.
  const [highlightVisitId, setHighlightVisitId] = useState(null);

  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get("visit");
    if (!wanted || !visits.length) return;
    setHighlightVisitId(wanted);
    // After paint, or the row is not on the page yet to scroll to.
    const timer = setTimeout(() => {
      document.getElementById(`visit-${wanted}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 150);
    return () => clearTimeout(timer);
  }, [visits]);

  const [examSteps, setExamSteps] = useState([]);
  const [stepProgress, setStepProgress] = useState([]);
  const [editingVisit, setEditingVisit] = useState(null);
  const [payingVisitId, setPayingVisitId] = useState(null);
  const [paymentForm, setPaymentForm] = useState({ amount: "", method: "Cash" });
  const [paymentSaving, setPaymentSaving] = useState(false);
  const [paymentError, setPaymentError] = useState("");
  const [whatsAppPicker, setWhatsAppPicker] = useState(false);
  // Which scan types require a report, so a visit whose scans need no report
  // never shows a "Report Done" row that can never legitimately be ticked.
  const [examTypes, setExamTypes] = useState([]);
  const [employees, setEmployees] = useState([]);
  const { profile, isAdmin, can } = usePermissions();
  const [fileBusy, setFileBusy] = useState(null);
  // Removing or replacing a colleague's upload is destructive on clinical data,
  // so it needs the Patients module rather than just being signed in.
  const canManageFiles = isAdmin || can("patients");
  const [editingInfo, setEditingInfo] = useState(false);
  const [infoDraft, setInfoDraft] = useState({ name: "", mobile: "", email: "", dob: "" });
  const [infoError, setInfoError] = useState("");
  const [savingInfo, setSavingInfo] = useState(false);

  useEffect(() => {
    load();
    loadFiles();
    loadEmployees();
  }, [id]);

  // Live refresh. Two people work the same patient at once - reception logs the
  // payment while the technician uploads the scan - and each was seeing a stale
  // page until they reloaded by hand.
  //
  // Scoped to THIS patient's rows, and debounced: a 10-file batch upload fires
  // 10 inserts in a few seconds, and refetching per event would hammer the
  // database for no benefit.
  useEffect(() => {
    if (!id) return;
    let timer = null;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        load();
        loadFiles();
      }, 600);
    };

    const channel = supabase
      .channel(`patient-${id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "visits", filter: `patient_id=eq.${id}` }, refresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "patient_files", filter: `patient_id=eq.${id}` }, refresh)
      .subscribe();

    return () => {
      clearTimeout(timer);
      supabase.removeChannel(channel);
    };
  }, [id]);

  function startEditInfo() {
    setInfoDraft({
      name: patient.name || "",
      mobile: patient.mobile || "",
      email: patient.email || "",
      dob: patient.dob || "",
    });
    setInfoError("");
    setEditingInfo(true);
  }

  async function handleSaveInfo() {
    // Date of birth is required for every patient. Four older records have
    // none; they have to get one the next time anyone edits them, rather
    // than a blank date being saved back.
    const todayCairo = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
    if (!infoDraft.dob) {
      setInfoError("Date of birth is required.");
      return;
    }
    if (infoDraft.dob > todayCairo || infoDraft.dob < "1900-01-01") {
      setInfoError("That date of birth is not valid.");
      return;
    }
    if (!infoDraft.name || !infoDraft.mobile) {
      setInfoError("Name and mobile number are required.");
      return;
    }
    setSavingInfo(true);
    const nameChanged = infoDraft.name !== (patient.name || "");
    const dobChanged = (infoDraft.dob || null) !== (patient.dob || null);
    const { error } = await supabase
      .from("patients")
      .update({
        name: infoDraft.name,
        mobile: formatPhone(infoDraft.mobile),
        email: infoDraft.email || null,
        dob: infoDraft.dob || null,
      })
      .eq("id", id);
    setSavingInfo(false);
    if (error) {
      setInfoError(error.message);
      return;
    }
    // A corrected name/birthdate only matters to the CBCT gateway if a
    // worklist entry for this patient was already pushed to Orthanc with the
    // old data - anything not yet pushed picks up the fresh value on its own
    // next push (worklist-queue re-reads current patient data every poll),
    // and anything already scanned is done, so there's nothing left to fix
    // there. 'needs_resync' tells the gateway to delete that stale entry and
    // push a corrected one under the same identifiers.
    if (nameChanged || dobChanged) {
      await supabase
        .from("visits")
        .update({ dicom_worklist_status: "needs_resync" })
        .eq("patient_id", id)
        .eq("dicom_worklist_status", "worklist_created");
    }
    logActivity({
      actorId: profile?.id,
      actorName: profile?.name,
      actorType: "admin",
      action: "edited_patient",
      entityType: "patient",
      entityId: id,
      details: { name: infoDraft.name },
    });
    setEditingInfo(false);
    load();
  }

  async function logPayment(visit) {
    const amount = Number(paymentForm.amount);
    if (!amount || amount <= 0) {
      setPaymentError("Enter an amount greater than zero.");
      return;
    }
    setPaymentSaving(true);
    setPaymentError("");
    const { error: err } = await supabase.from("visit_payments").insert({
      visit_id: visit.id,
      amount,
      payment_method: paymentForm.method,
      created_by_id: profile?.id || null,
      created_by_name: profile?.name || null,
    });
    // Card payments prove themselves against Paymob a moment later, but only
    // once the row actually saved.
    if (!err) verifyPaymentSoon(paymentForm.method);
    setPaymentSaving(false);
    if (err) {
      setPaymentError(err.message);
      return;
    }
    setPayingVisitId(null);
    setPaymentForm({ amount: "", method: "Cash" });
    load();
  }

  async function loadEmployees() {
    const { data } = await supabase.from("employees").select("id, name").eq("is_active", true).order("name");
    setEmployees(data || []);
  }

  async function loadFiles() {
    // These endpoints now require a signed-in member of staff.
    const { data: sess } = await supabase.auth.getSession();
    const res = await fetch(`/api/drive/list?patientId=${id}`, {
      headers: { Authorization: `Bearer ${sess?.session?.access_token || ""}` },
    });
    const data = await res.json();
    setFiles(data.files || []);
  }

  // A batch, not a single file: staff routinely have 10+ images off one scan
  // and were picking them one at a time, choosing the type again each time.
  const [pendingFiles, setPendingFiles] = useState([]);
  const [dragActive, setDragActive] = useState(false);
  const [batchStatus, setBatchStatus] = useState("");
  // Visit History filter. A long-standing patient can have a dozen visits, and
  // finding the one scan a doctor is asking about meant scrolling all of them.
  const [visitFilter, setVisitFilter] = useState({ from: "", to: "", scanType: "" });

  function handleFilePicked(e) {
    const picked = Array.from(e.target.files || []);
    if (!picked.length) return;
    setPendingFiles(picked);
    e.target.value = ""; // allow picking the same file again later
  }

  function handleDrop(e) {
    e.preventDefault();
    setDragActive(false);
    if (uploading) return;
    const dropped = Array.from(e.dataTransfer?.files || []);
    // Type is chosen AFTER the drop, in the same modal the button flow uses,
    // so a drag-and-drop upload can never be filed under the wrong type by
    // skipping that step.
    if (dropped.length) setPendingFiles(dropped);
  }

  async function handleFileUpload(fileType, visitId) {
    const batch = pendingFiles;
    if (!batch.length) return;
    setPendingFiles([]);
    setUploading(true);
    setUploadProgress(0);
    const { data: session } = await supabase.auth.getSession();
    const uploaderEmail = session.session?.user?.email || null;
    const { data: profile } = uploaderEmail
      ? await supabase.from("staff_profiles").select("name").eq("email", uploaderEmail).maybeSingle()
      : { data: null };

    // Sequential, not parallel: the file numbering is derived per file from how
    // many already exist, and firing them together would hand several files the
    // same number. It also keeps the progress bar meaningful.
    const failures = [];
    for (let i = 0; i < batch.length; i++) {
      const file = batch[i];
      setBatchStatus(batch.length > 1 ? tx("File {i} of {n} - {name}", { i: i + 1, n: batch.length, name: file.name }) : file.name);
      setUploadProgress(0);
      try {
        const fileId = await uploadFileToDrive({
          file,
          initEndpoint: "/api/drive/upload-session",
          initBody: {
            patientId: id,
            filename: file.name,
            mimeType: file.type,
            fileType,
            visitId,
            batchOffset: i,
          },
          onProgress: (frac) => setUploadProgress(Math.round(frac * 100)),
          authToken: session.session?.access_token,
        });

        const { data: us } = await supabase.auth.getSession();
        const res = await fetch("/api/drive/upload-complete", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${us?.session?.access_token || ""}`,
          },
          body: JSON.stringify({
            fileId,
            patientId: id,
            filename: file.name,
            fileType,
            visitId,
            uploaderEmail,
            uploaderName: profile?.name || uploaderEmail,
          }),
        });
        const data = await res.json();
        if (data.error) {
          failures.push(`${file.name}: ${tx(data.error)}`);
        } else {
          logActivity({
            actorId: profile?.id,
            actorName: profile?.name,
            actorType: profile?.role === "admin" ? "admin" : "employee",
            action: `uploaded_${fileType}`,
            entityType: "patient_file",
            entityId: data.id || null,
            details: { patientId: id, patientName: patient?.name, fileName: file.name },
          });
        }
      } catch (e) {
        // One bad file does not abandon the other nine - collect and carry on,
        // then report the whole set at the end.
        failures.push(`${file.name}: ${tx(e.message || "upload failed")}`);
      }
    }

    await loadFiles();
    await load();
    setUploading(false);
    setUploadProgress(0);
    setBatchStatus("");
    if (failures.length) {
      alert(`${tx("{failed} of {n} file(s) failed:", { failed: failures.length, n: batch.length })}\n\n${failures.join("\n")}`);
    }
  }

  async function load() {
    setLoading(true);
    // The patient, their visits and their login do not depend on each other, so
    // they are fetched together rather than in a chain of round trips.
    const [{ data: p }, { data: v }, { data: auth }, { data: et }, { data: steps }, { data: progress }] = await Promise.all([
      supabase.from("patients").select("*").eq("id", id).single(),
      supabase
      .from("visits")
      .select("id, created_at, scan_types, exam_type_ids, exam_date, exam_time, payment_status, branch_id, doctor_id, amount_due, amount_paid, scanned, raw_data_uploaded, report_done, paid_at, scanned_at, raw_data_uploaded_at, report_done_at, scanned_by_name, raw_data_uploaded_by_name, report_done_by_name, assigned_employee_id, assigned_at, dicom_worklist_status, dicom_study_uid, dicom_accession_number, doctors(id, name, phone, phone_2, email, clinic_code, username), branches(name), invoices(id, created_at, created_by_name), employees!visits_assigned_employee_id_fkey(name), visit_payments(id, amount, payment_method, created_by_name, created_at, payment_verification, paymob_transaction_id, paymob_card_brand, paymob_card_last4, paymob_fees, verified_by_name)")
      .eq("patient_id", id)
        // Latest first, and within the same day the later time first.
        .order("exam_date", { ascending: false })
        .order("exam_time", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false }),
      // Goes through a service-role route rather than querying patient_auth
      // directly: that table is RLS-locked with no policies, so a staff
      // client always read back nothing and the page believed every patient
      // was account-less.
      // Bounded on purpose. This sits in a Promise.all, and fetch has no
      // default timeout, so one stalled request used to leave the whole page
      // on "loading" with no error - which is what made staff believe a saved
      // visit had failed and add it a second time. Portal credentials are the
      // least important thing here, so they give up rather than hold up the
      // patient's record.
      (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        try {
          const { data: cs } = await supabase.auth.getSession();
          const r = await fetch("/api/patients/credential-status", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${cs?.session?.access_token || ""}`,
            },
            body: JSON.stringify({ patientId: id }),
            signal: controller.signal,
          });
          const d = await r.json();
          return { data: d?.hasAccount ? d : null };
        } catch {
          return { data: null };
        } finally {
          clearTimeout(timer);
        }
      })(),
      // Fetched in this first wave, not after render: visitNeedsReport defaults
      // to true while unknown, so loading it later made the "Report Done" row
      // flash in and then vanish on every no-report visit.
      supabase.from("exam_types").select("id, name, requires_report, branch_id"),
      // Loaded in the same wave for the same reason: the timeline is built
      // from these, and arriving late would rewrite every visit card on screen.
      supabase.from("exam_type_steps").select("*").eq("is_active", true).order("sort_order"),
      supabase.from("visit_step_progress").select("*"),
    ]);
    setExamTypes(et || []);
    setExamSteps(steps || []);
    setStepProgress(progress || []);

    // Per-visit Drive folders, so staff can jump straight to the folder for one
    // scan instead of opening the patient folder and hunting through visits.
    const visitIds = (v || []).map((x) => x.id);
    const hasMobile = p?.mobile && p.mobile !== "0";
    const gatewayVisitIds = (v || []).filter((x) => x.dicom_worklist_status).map((x) => x.id);
    const [{ data: vf }, { data: others }, { data: gwLog }] = await Promise.all([
      visitIds.length
        ? supabase
            .from("drive_folder_index")
            .select("entity_id, drive_folder_id")
            .eq("entity_type", "visit")
            .neq("drive_folder_id", "pending")
            .in("entity_id", visitIds)
        : Promise.resolve({ data: [] }),
      // Other people registered on this same number - siblings, parent and
      // child, a shared household phone. They are separate patients with
      // separate Drive folders, and staff had no way to get from one to the
      // other except searching the name again.
      hasMobile
        ? supabase.from("patients").select("id, name, drive_folder_id").eq("mobile", p.mobile).neq("id", id)
        : Promise.resolve({ data: [] }),
      // Only fetched for visits actually on the CBCT gateway path - most
      // visits never touch this table, so this stays a no-op for them.
      gatewayVisitIds.length
        ? supabase
            .from("gateway_sync_log")
            .select("visit_id, event_type, created_at")
            .in("visit_id", gatewayVisitIds)
            .order("created_at", { ascending: true })
        : Promise.resolve({ data: [] }),
    ]);
    setVisitFolders(Object.fromEntries((vf || []).map((r) => [r.entity_id, r.drive_folder_id])));
    setSameMobile(others || []);
    // Earliest timestamp per event type per visit - a resend/retry can log
    // the same event_type twice, and the first one is when that checkpoint
    // was genuinely first reached.
    const gwByVisit = {};
    for (const row of gwLog || []) {
      if (!row.visit_id) continue;
      gwByVisit[row.visit_id] = gwByVisit[row.visit_id] || {};
      if (!gwByVisit[row.visit_id][row.event_type]) gwByVisit[row.visit_id][row.event_type] = row.created_at;
    }
    setGatewayLog(gwByVisit);

    setPatient(p);
    setVisits(v || []);
    setCredentials(auth);
    setLoading(false);
  }

  // A visit needs a report if ANY of its scan types is flagged requires_report
  // for that visit's own branch. Branch is matched loosely: rows with no branch
  // set (legacy) still count, so nothing silently stops requiring a report.
  // The stages this visit actually goes through, taken from the scan types on
  // it rather than the same hardcoded three for everybody. A visit with two
  // scan types shows the union of their steps, in order, each named once.
  // Steps carrying a legacy_field are stored on the visit itself and go through
  // toggleStage. Everything the clinic has added since lives here instead.
  // Paymob publishes a charge within minutes, but the sync that matches it runs
  // on a schedule - so a payment taken a moment ago is genuinely unconfirmed
  // until the next run. This lets whoever took it check straight away rather
  // than waiting, which is precisely when they want to know.
  const [recheck, setRecheck] = useState({ busy: false, message: "" });

  async function recheckCards() {
    setRecheck({ busy: true, message: "" });
    try {
      const { data: sess } = await supabase.auth.getSession();
      const res = await fetch("/api/paymob/sync", {
        headers: { Authorization: `Bearer ${sess?.session?.access_token || ""}` },
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || j.ok === false) {
        setRecheck({ busy: false, message: j.error || "Could not reach Paymob just now. Try again shortly." });
        return;
      }
      await load();
      setRecheck({ busy: false, message: "" });
    } catch (e) {
      setRecheck({ busy: false, message: e.message });
    }
  }

  async function toggleCustomStep(v, step, currentlyDone) {
    const now = new Date().toISOString();
    const { error: err } = await supabase.from("visit_step_progress").upsert(
      {
        visit_id: v.id,
        step_id: step.id,
        step_name: step.name,
        done: !currentlyDone,
        done_at: currentlyDone ? null : now,
        done_by_id: currentlyDone ? null : profile?.id || null,
        done_by_name: currentlyDone ? null : profile?.name || null,
      },
      { onConflict: "visit_id,step_id" }
    );
    if (err) return alert(tx(err.message));
    load();
  }

  function visitSteps(v) {
    const ids = new Set(
      (v.exam_type_ids || []).filter(Boolean).length
        ? (v.exam_type_ids || []).filter(Boolean)
        : examTypes
            .filter((e) => (v.scan_types || []).includes(e.name))
            .map((e) => e.id)
    );
    const seen = new Set();
    return examSteps
      .filter((st) => ids.has(st.exam_type_id) && st.is_active)
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
      .filter((st) => {
        const key = st.legacy_field || st.name.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

  function visitNeedsReport(v) {
    const names = v.scan_types || [];
    if (!names.length || !examTypes.length) return true;
    return names.some((n) =>
      examTypes.some(
        (e) =>
          e.name === n &&
          e.requires_report &&
          (!e.branch_id || !v.branch_id || e.branch_id === v.branch_id)
      )
    );
  }

  async function generateNewPassword() {
    // If this patient already has a username, reuse it - regenerating a
    // password should never change who they log in as. Only when there is
    // no existing username yet do we need to pick one, and since phone
    // numbers aren't guaranteed unique (family members share a number), that
    // pick has to go through the same collision check every other credential
    // creation path in this app already uses - skipping it here was exactly
    // what caused "could not generate credentials" for a patient who shared
    // a phone with someone who'd already claimed that username.
    const baseUsername = credentials?.username || patient.mobile.replace(/\D/g, "");
    const username = credentials?.username
      ? baseUsername
      : await resolvePatientUsername(baseUsername, id);
    const { data: pwd } = await supabase.rpc("create_patient_credentials", { p_patient_id: id, p_username: username });
    // Whatever they had before, they are now back on a staff-issued temporary
    // password and will be forced to set their own at next login.
    setCredentials({ hasAccount: true, username, hasOwnPassword: false });
    return pwd;
  }

  async function handleCustomerWhatsApp() {
    const portalUrl = `${APP_URL}/portal`;

    // Once the patient has set their own password, this message carries the
    // link and their username only. It used to call generateNewPassword()
    // unconditionally, so every routine send silently replaced the password
    // they had chosen and locked them out of their own portal without any
    // warning - on a button staff press as a matter of routine.
    if (credentials?.hasOwnPassword) {
      const username = credentials.username;
      const link = portalLinkWhatsAppLink({ mobile: patient.mobile, patientName: patient.name, portalUrl, username });
      const { data: session } = await supabase.auth.getUser();
      await supabase.from("whatsapp_log").insert({
        message_type: "customer",
        rendered_text: buildPortalLinkMessage({ patientName: patient.name, portalUrl, username }),
        sent_at: new Date().toISOString(),
        sent_by: session?.user?.id || null,
      });
      window.open(link, "_blank");
      return;
    }

    // No account yet, or still on a staff-issued temporary password nobody can
    // look up - a fresh one is the only thing we can actually send.
    const pwd = await generateNewPassword();
    const username = credentials?.username || patient.mobile.replace(/\D/g, "");
    const link = customerWhatsAppLink({
      mobile: patient.mobile,
      patientName: patient.name,
      portalUrl,
      username,
      password: pwd,
    });
    const { data: session } = await supabase.auth.getUser();
    await supabase.from("whatsapp_log").insert({
      message_type: "customer",
      // Redacted before it is stored. The customer is told we keep no copy of
      // their password, so the message archive must not quietly hold one.
      rendered_text: redactPasswords(buildCustomerMessage({ patientName: patient.name, portalUrl, username, password: pwd })),
      sent_at: new Date().toISOString(),
      sent_by: session?.user?.id || null,
    });
    window.open(link, "_blank");
  }

  async function handleScanWhatsApp(visit) {
    const payload = {
      branch: visit.branches?.name || "",
      patientName: patient.name,
      mobile: patient.mobile,
      email: patient.email,
      scanTypes: (visit.scan_types || []).join(", "),
      doctorName: visit.doctors?.name,
      doctorPhone: visit.doctors?.phone,
      doctorPhone2: visit.doctors?.phone_2,
      doctorEmail: visit.doctors?.email,
      clinicCode: visit.doctors?.clinic_code,
    };
    const link = scanWhatsAppLink(payload);
    const { data: session } = await supabase.auth.getUser();
    await supabase.from("whatsapp_log").insert({
      visit_id: visit.id,
      message_type: "scan",
      rendered_text: buildScanMessage(payload),
      sent_at: new Date().toISOString(),
      sent_by: session?.user?.id || null,
    });
    window.open(link, "_blank");
  }

  // Doctor-side equivalent of sendPatientWhatsApp. Reuses the exact message
  // builders the doctor profile page already uses, so a doctor receives the
  // same wording no matter which screen it was sent from.
  async function sendDoctorWhatsApp(visit, type) {
    const doc = visit.doctors;
    if (!doc?.phone) return;
    const { data: session } = await supabase.auth.getUser();
    const scanTypes = (visit.scan_types || []).join(", ");
    const args = { doctorName: doc.name, patientName: patient.name, scanTypes, examDate: visit.exam_date };
    let text, link;

    if (type === "greeting") {
      // The doctor's own portal link, the counterpart of the patient Greeting.
      // Every one of the 166 doctors already has an account, so this sends the
      // link and their username - it never issues a new password, which would
      // lock a doctor out of a portal they are already using.
      const portalUrl = `${APP_URL}/portal`;
      text = buildDoctorPortalLinkMessage({ doctorName: doc.name, portalUrl, username: doc.username });
      link = doctorPortalLinkWhatsAppLink({ mobile: doc.phone, doctorName: doc.name, portalUrl, username: doc.username });
    } else if (type === "report") {
      text = buildDoctorReportMessage(args);
      link = doctorReportWhatsAppLink({ mobile: doc.phone, ...args });
    } else if (type === "raw_data") {
      text = buildDoctorRawDataMessage(args);
      link = doctorRawDataWhatsAppLink({ mobile: doc.phone, ...args });
    } else if (type === "invoice") {
      text = buildDoctorVisitInvoiceMessage({ ...args, amount: visit.amount_due });
      link = doctorVisitInvoiceWhatsAppLink({ mobile: doc.phone, ...args, amount: visit.amount_due });
    } else {
      link = directWhatsAppLink(doc.phone);
    }

    if (text) {
      await supabase.from("whatsapp_log").insert({
        visit_id: visit.id,
        message_type: `doctor_${type}`,
        rendered_text: text,
        sent_at: new Date().toISOString(),
        sent_by: session?.user?.id || null,
      });
    }
    window.open(link, "_blank");
  }

  async function sendPatientWhatsApp(visit, type) {
    const { data: session } = await supabase.auth.getUser();
    let text, link;
    const scanTypes = (visit.scan_types || []).join(", ");

    if (type === "greeting") {
      return handleCustomerWhatsApp();
    } else if (type === "report") {
      text = buildPatientReportMessage({ patientName: patient.name, scanTypes, examDate: visit.exam_date });
      link = patientReportWhatsAppLink({ mobile: patient.mobile, patientName: patient.name, scanTypes, examDate: visit.exam_date });
    } else if (type === "invoice") {
      let amount = visit.amount_due;
      let invoiceNumber = null;
      if (visit.invoices?.[0]?.id) {
        const { data: inv } = await supabase.from("invoices").select("invoice_number, amount").eq("id", visit.invoices[0].id).maybeSingle();
        if (inv) {
          amount = inv.amount;
          invoiceNumber = inv.invoice_number;
        }
      }
      text = buildPatientInvoiceMessage({ patientName: patient.name, invoiceNumber, amount });
      link = patientInvoiceWhatsAppLink({ mobile: patient.mobile, patientName: patient.name, invoiceNumber, amount });
    } else if (type === "raw_data") {
      text = buildPatientRawDataMessage({ patientName: patient.name, scanTypes, examDate: visit.exam_date });
      link = patientRawDataWhatsAppLink({ mobile: patient.mobile, patientName: patient.name, scanTypes, examDate: visit.exam_date });
    } else {
      // Direct - no pre-filled text, just opens a chat with the patient.
      link = directWhatsAppLink(patient.mobile);
    }

    if (text) {
      await supabase.from("whatsapp_log").insert({
        visit_id: visit.id,
        message_type: `patient_${type}`,
        rendered_text: text,
        sent_at: new Date().toISOString(),
        sent_by: session?.user?.id || null,
      });
    }
    window.open(link, "_blank");
  }

  async function handleDeleteVisit(visit) {
    const hasPaid = visit.payment_status === "paid" || visit.payment_status === "partial";
    const warning = hasPaid
      ? tx("Delete this visit ({scans}, {date})? It has a logged payment - deleting it also removes that payment, its cash-ledger entry where it can be found, and any invoice. This can't be undone.", { scans: (visit.scan_types || []).join(", "), date: visit.exam_date })
      : tx("Delete this visit ({scans}, {date})? This can't be undone.", { scans: (visit.scan_types || []).join(", "), date: visit.exam_date });
    if (!confirm(warning)) return;
    const { data: session } = await supabase.auth.getSession();
    const res = await fetch(`/api/visits/${visit.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.session?.access_token}` },
    });
    const data = await res.json();
    if (!res.ok) {
      alert(tx(data.error || "Could not delete this visit."));
      return;
    }
    // No warning to show any more: the cash entries are removed by their own
    // link to the payment rather than by a guess that could not tell two
    // identical entries apart, so there is nothing left for a person to
    // reconcile by hand afterwards.
    await syncPatientLastVisitDate(supabase, patient.id);
    load();
  }

  async function handleGenerateInvoice(visit) {
    // A visit has ONE receipt. This returns the existing one if the visit
    // already has a number, and only mints a new serial when it does not - so
    // pressing Generate twice, or two members of staff opening the same visit,
    // cannot hand a patient two different numbers for one payment.
    const { data: inv, error } = await supabase
      .rpc("get_or_create_invoice", {
        p_visit_id: visit.id,
        p_amount: visit.amount_due,
        p_patient_name: patient.name,
        p_exam: (visit.scan_types || []).join(", "),
        p_exam_date: visit.exam_date,
        // {{trans}} on the original receipt template - the payment reference
        // printed beside the amount.
        p_trans:
          (visit.visit_payments || []).map((x) => x.payment_method).find((m) => m && m !== "Unknown") || null,
        // Who actually pressed the button - the RPC's insert had no way to
        // know this before, so every invoice's "By" was blank regardless of
        // who generated it.
        p_created_by_id: profile?.id || null,
        p_created_by_name: profile?.name || null,
      })
      .single();
    if (error) {
      alert(tx(error.message));
      return;
    }
    logActivity({
      actorId: profile?.id,
      actorName: profile?.name,
      actorType: profile?.role === "admin" ? "admin" : "employee",
      action: "generated_invoice",
      entityType: "invoice",
      entityId: inv.id,
      details: { patientId: id, patientName: patient?.name, visitId: visit.id, amount: visit.amount_due },
    });
    router.push(`/dashboard/invoices/${inv.id}`);
  }

  async function authToken() {
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token;
  }

  async function deleteFile(f) {
    if (!confirm(tx("Remove \"{name}\"?\n\nIt is moved to the Drive bin, so it can be restored there for 30 days if this was a mistake.", { name: f.name }))) return;
    setFileBusy(f.id);
    const res = await fetch("/api/drive/file", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await authToken()}` },
      body: JSON.stringify({ fileId: f.id, patientId: id }),
    });
    const j = await res.json();
    setFileBusy(null);
    if (!res.ok) return alert(tx(j.error || "Could not remove that file."));
    loadFiles();
  }

  async function replaceFile(f) {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file) return;
      setFileBusy(f.id);
      try {
        const token = await authToken();
        // The replacement goes into the SAME folder as the original, so a
        // corrected file cannot drift into a different visit than the one it fixes.
        const newId = await uploadFileToDrive({
          file,
          initEndpoint: "/api/drive/file",
          initBody: { fileId: f.id, fileName: file.name, mimeType: file.type, sizeBytes: file.size },
          onProgress: (fr) => setUploadProgress(Math.round(fr * 100)),
          authToken: token,
        });
        const res = await fetch("/api/drive/file", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ oldFileId: f.id, newFileId: newId, fileName: file.name }),
        });
        const j = await res.json();
        if (!res.ok) throw new Error(j.error || "Could not finish the replacement");
        loadFiles();
      } catch (e) {
        alert(tx(e.message));
      }
      setUploadProgress(0);
      setFileBusy(null);
    };
    picker.click();
  }

  async function toggleStage(visit, field) {
    const newValue = !visit[field];
    const tsField = `${field}_at`;
    const byField = `${field}_by_name`;

    // Un-marking a stage is restricted to the person who set it, or an admin.
    // These flags are a record of who did the work; letting anyone clear
    // someone else's mark makes the audit stamp meaningless and lets one
    // employee quietly undo another's completed step.
    if (!newValue) {
      const setBy = visit[byField];
      if (setBy && setBy !== profile?.name && !isAdmin) {
        // Tell them exactly where to go rather than leaving them stuck - this is
        // the case the client described as "needs admin permission", and the
        // bug report form is the route for it.
        alert(
          tx("This was marked by {name}. Only {name} or an admin can undo it.", { name: setBy }) + "\n\n" +
          tx("If it was marked in error, open \"Report a Problem\" in the sidebar and submit it there — include this patient's name and the visit date, and an admin will correct it.")
        );
        return;
      }
    }
    // Only marking on records who did it - unmarking clears the stamp along
    // with the timestamp, since it no longer reflects the visit's current
    // state and shouldn't be shown as if it still does.
    const update = {
      [field]: newValue,
      [tsField]: newValue ? new Date().toISOString() : null,
      [byField]: newValue ? profile?.name || null : null,
    };
    await supabase.from("visits").update(update).eq("id", visit.id);
    setVisits((prev) => prev.map((v) => (v.id === visit.id ? { ...v, ...update } : v)));
    logActivity({
      actorId: profile?.id,
      actorName: profile?.name,
      actorType: profile?.role === "admin" ? "admin" : "employee",
      action: newValue ? `marked_${field}` : `unmarked_${field}`,
      entityType: "visit",
      entityId: visit.id,
      details: { patientId: id, patientName: patient?.name },
    });
  }

  async function reassignEmployee(visit, employeeId) {
    const update = { assigned_employee_id: employeeId || null, assigned_at: employeeId ? new Date().toISOString() : null };
    await supabase.from("visits").update(update).eq("id", visit.id);
    const emp = employees.find((e) => e.id === employeeId);
    setVisits((prev) => prev.map((v) => (v.id === visit.id ? { ...v, ...update, employees: emp ? { name: emp.name } : null } : v)));
    logActivity({
      actorId: profile?.id,
      actorName: profile?.name,
      actorType: profile?.role === "admin" ? "admin" : "employee",
      action: "reassigned_scan",
      entityType: "visit",
      entityId: visit.id,
      details: { patientId: id, patientName: patient?.name, assignedTo: emp?.name || null },
    });
  }

  // Only the scan types this patient has actually had, so the dropdown is a
  // handful of relevant options rather than the whole 28-row price list.
  const patientScanTypes = Array.from(
    new Set(visits.flatMap((v) => v.scan_types || []))
  ).sort();

  const filteredVisits = visits.filter((v) => {
    if (visitFilter.from && (!v.exam_date || v.exam_date < visitFilter.from)) return false;
    if (visitFilter.to && (!v.exam_date || v.exam_date > visitFilter.to)) return false;
    if (visitFilter.scanType && !(v.scan_types || []).includes(visitFilter.scanType)) return false;
    return true;
  });

  // A raw DICOM export is a folder of numbered slices. Uploaded unzipped, one
  // scan became 326 rows on this page - and because the page lists every file
  // twice, once under its visit and once in the grid below, 652 cards. The
  // listing now hands back one entry per sequence carrying its members, and
  // this renders that entry as the single scan it is, openable slice by slice
  // for whoever actually needs one.
  const [openSeries, setOpenSeries] = useState({});

  function FileCard({ f }) {
    const { t } = useT();
    const isSeries = f.seriesCount > 1;
    const expanded = !!openSeries[f.id];
    return (
      <div style={{ border: "1px solid #eee", borderRadius: 10, padding: 12, gridColumn: isSeries && expanded ? "1 / -1" : undefined }}>
        {isSeries ? (
          <>
            <div style={{ fontSize: 13, fontWeight: 600, color: theme.navy }} title={`${f.name} … ${f.series[f.series.length - 1].name}`}>
              {f.displayName || f.name}
            </div>
            <div style={{ fontSize: 11, color: theme.gray, marginTop: 4 }}>
              {new Date(f.createdTime).toLocaleDateString()} &middot; {t("{n} files in one set", { n: f.seriesCount })}
            </div>
            <button
              onClick={() => setOpenSeries((s) => ({ ...s, [f.id]: !s[f.id] }))}
              style={{ ...fileActionBtn, marginTop: 8 }}
            >
              {expanded ? t("Hide files") : t("Show all {n}", { n: f.seriesCount })}
            </button>
            {expanded && (
              <div style={{ marginTop: 10, maxHeight: 320, overflowY: "auto", border: "1px solid #f0f0f3", borderRadius: 8 }}>
                {f.series.map((m) => (
                  <div key={m.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "6px 10px", borderBottom: "1px solid #f6f6f8" }}>
                    <a href={m.webViewLink} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: theme.navy, textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {m.name}
                    </a>
                    {canManageFiles && (
                      <button onClick={() => deleteFile(m)} disabled={fileBusy === m.id} style={{ ...fileActionBtn, color: "#ba1a1a", borderColor: "#f0c9c9", flexShrink: 0 }}>
                        {t("Delete")}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <a href={f.webViewLink} target="_blank" rel="noreferrer" style={{ display: "block", textDecoration: "none", color: theme.navy }}>
              <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={f.name}>
                {f.displayName || f.name}
              </div>
              <div style={{ fontSize: 11, color: theme.gray, marginTop: 4 }}>
                {new Date(f.createdTime).toLocaleDateString()}
                {f.typeLabel ? ` · ${f.typeLabel}` : ""}
              </div>
            </a>
            <ViewOnlineLink fileId={f.id} name={f.name} />
            {canManageFiles && (
              <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                <button onClick={() => replaceFile(f)} disabled={fileBusy === f.id} style={fileActionBtn}>
                  {fileBusy === f.id ? "..." : t("Replace")}
                </button>
                <button onClick={() => deleteFile(f)} disabled={fileBusy === f.id} style={{ ...fileActionBtn, color: "#ba1a1a", borderColor: "#f0c9c9" }}>
                  {t("Delete")}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  if (loading) return <p style={{ color: theme.gray }}>{t("Loading...")}</p>;
  if (!patient) return <p style={{ color: theme.gray }}>{t("Patient not found.")}</p>;

  return (
    <div>
      <div style={{ background: "#fff", borderRadius: 16, padding: 24, marginBottom: 24, boxShadow: "0 4px 20px rgba(39,33,77,0.06)" }}>
        {!editingInfo ? (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <h1 style={{ color: theme.navy, margin: 0 }}>{patient.name}</h1>
            <p style={{ color: theme.gray, margin: "4px 0" }}>
              <Ltr>{formatPhone(patient.mobile)}</Ltr>
              {patient.dob && <> · <bdi>{new Date(patient.dob).toLocaleDateString(dateLocale(), { day: "numeric", month: "long", year: "numeric" })}</bdi></>}
              {patient.email && ` · ${patient.email}`}
            </p>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
          {/* Straight into the patient's Drive folder. Staff were opening Drive
              and searching by name to find it, which is slow and lands on the
              wrong folder whenever two patients share a name. */}
          {/* No doctor button here. Each visit card already carries a link to
              its OWN referring doctor, which is the accurate one - a header
              button can only show the most recent visit's doctor, and would
              contradict the card whenever a patient was referred by more than
              one doctor. */}
          {patient.drive_folder_id && (
            <a
              href={`https://drive.google.com/drive/folders/${patient.drive_folder_id}`}
              target="_blank"
              rel="noreferrer"
              style={{ padding: "10px 18px", borderRadius: 8, border: `1px solid ${theme.gold}`, background: theme.goldLight, color: theme.navy, fontWeight: 700, fontSize: 13, textDecoration: "none", whiteSpace: "nowrap" }}
            >
              {t("Open Drive Folder")}
            </a>
          )}
          {isAdmin && (
            <button onClick={startEditInfo} style={{ padding: "10px 18px", borderRadius: 8, border: `1px solid ${theme.navy}`, background: "#fff", color: theme.navy, fontWeight: 700, cursor: "pointer", fontSize: 13 }}>
              {t("Edit")}
            </button>
          )}
          {isAdmin && (
            <DeleteEntityButton
              entityLabel="patient"
              entityName={patient.name}
              onDelete={async () => {
                // A plain delete on patients could not work: visits.patient_id
                // is ON DELETE NO ACTION, so this failed on a foreign key for
                // anyone who had ever had a visit - and their payments stayed
                // on the cash screen. delete_patient_cascade removes the
                // visits first, which cascades to their payments and takes the
                // cash entries with them, keeps any real report by unlinking
                // it rather than destroying it, and does the whole thing in
                // one transaction.
                const { error } = await supabase.rpc("delete_patient_cascade", { p_patient_id: id });
                if (error) throw error;
                logActivity({
                  actorId: profile?.id,
                  actorName: profile?.name,
                  actorType: "admin",
                  action: "deleted_patient",
                  entityType: "patient",
                  entityId: id,
                  details: { name: patient.name, mobile: patient.mobile },
                });
              }}
              onDeleted={() => router.push("/dashboard/patients")}
            />
          )}
          </div>
        </div>
        ) : (
        <div>
          <h3 style={{ color: theme.navy, marginTop: 0 }}>{t("Edit Patient Info")}</h3>
          <p style={{ fontSize: 11, color: theme.gray, marginTop: -8, marginBottom: 16 }}>{t("Admin only.")}</p>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div>
              <label style={editLabel}>{t("Name")}</label>
              <input style={editInp} value={infoDraft.name} onChange={(e) => setInfoDraft({ ...infoDraft, name: e.target.value })} />
            </div>
            <div>
              <label style={editLabel}>{t("Mobile")}</label>
              <input style={editInp} value={infoDraft.mobile} onChange={(e) => setInfoDraft({ ...infoDraft, mobile: e.target.value })} placeholder="+20 1X XXX XXXX" />
            </div>
            <div>
              <label style={editLabel}>{t("Date of Birth")} <span style={{ color: "#ba1a1a" }}>*</span></label>
              <input type="date" style={editInp} min="1900-01-01" value={infoDraft.dob} onChange={(e) => setInfoDraft({ ...infoDraft, dob: e.target.value })} />
            </div>
            <div>
              <label style={editLabel}>{t("Email")}</label>
              <input style={editInp} value={infoDraft.email} onChange={(e) => setInfoDraft({ ...infoDraft, email: e.target.value })} />
            </div>
          </div>
          {infoError && <p style={{ color: "#ba1a1a", fontSize: 13, marginTop: 8 }}>{t(infoError)}</p>}
          <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
            <button onClick={() => setEditingInfo(false)} style={{ padding: "10px 18px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, fontWeight: 600, cursor: "pointer" }}>
              {t("Cancel")}
            </button>
            <button onClick={handleSaveInfo} disabled={savingInfo} style={{ padding: "10px 18px", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, cursor: "pointer" }}>
              {savingInfo ? t("Saving...") : t("Save Changes")}
            </button>
          </div>
        </div>
        )}
      </div>

      <PortalAccessCard
        loginAs={{ type: "patient", id, name: patient.name }}
        hasAccount={!!credentials}
        username={credentials?.username}
        defaultUsername={(patient.mobile || "").replace(/\D/g, "")}
        onGenerate={async (username) => {
          const unique = await resolvePatientUsername(username, id);
          const { data } = await supabase.rpc("create_patient_credentials", { p_patient_id: id, p_username: unique });
          setCredentials({ hasAccount: true, username: unique, hasOwnPassword: false });
          return data;
        }}
        buildWhatsAppLink={(username, password) =>
          customerWhatsAppLink({
            mobile: patient.mobile,
            patientName: patient.name,
            portalUrl: `${APP_URL}/portal`,
            username,
            password,
          })
        }
      />

      {sameMobile.length > 0 && (
        <div style={{ background: "#fff8e1", border: "1px solid #f0e0a8", borderRadius: 12, padding: "14px 18px", marginBottom: 20 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "#7a5c00", marginBottom: 6 }}>
            {sameMobile.length === 1 ? t("1 other patient shares this mobile number") : t("{n} other patients share this mobile number", { n: sameMobile.length })}
          </div>
          <div style={{ fontSize: 12, color: theme.gray, marginBottom: 8 }}>
            {t("A shared number usually means family. Each is a separate patient with their own visits and their own Drive folder.")}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {sameMobile.map((o) => (
              <span key={o.id} style={{ display: "inline-flex", alignItems: "center", gap: 8, background: "#fff", border: "1px solid #eadfae", borderRadius: 999, padding: "5px 12px" }}>
                <a href={`/dashboard/patients/${o.id}`} style={{ fontSize: 12, fontWeight: 700, color: theme.navy, textDecoration: "none" }}>
                  {o.name}
                </a>
                {o.drive_folder_id && (
                  <a
                    href={`https://drive.google.com/drive/folders/${o.drive_folder_id}`}
                    target="_blank"
                    rel="noreferrer"
                    style={{ fontSize: 11, fontWeight: 700, color: theme.gold, textDecoration: "none" }}
                  >
                    {t("Drive")} {isAr ? "←" : "→"}
                  </a>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: 24 }}>
        <div style={{ background: "#fff", borderRadius: 16, padding: 24, boxShadow: "0 4px 20px rgba(39,33,77,0.06)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
            <h3 style={{ color: theme.navy, margin: 0 }}>{t("Visit History")}</h3>
            <button onClick={() => setShowAddScan(true)} style={{ ...smallBtn, background: theme.gold, color: theme.navy, fontWeight: 700, border: "none" }}>
              {t("+ Add New Scan")}
            </button>
          </div>
          <p style={{ fontSize: 11, color: theme.gray, marginTop: 0, marginBottom: 12 }}>
            {filteredVisits.length === visits.length
              ? (visits.length === 1 ? t("1 scan on record for this patient") : t("{n} scans on record for this patient", { n: visits.length }))
              : t("Showing {shown} of {n} scans", { shown: filteredVisits.length, n: visits.length })}
          </p>

          {visits.length > 0 && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", background: "#fbfbfc", border: "1px solid #f0f0f3", borderRadius: 10, padding: 12, marginBottom: 14 }}>
              <div>
                <div style={filterLabel}>{t("From")}</div>
                <input type="date" value={visitFilter.from} onChange={(e) => setVisitFilter({ ...visitFilter, from: e.target.value })} style={filterInp} />
              </div>
              <div>
                <div style={filterLabel}>{t("To")}</div>
                <input type="date" value={visitFilter.to} onChange={(e) => setVisitFilter({ ...visitFilter, to: e.target.value })} style={filterInp} />
              </div>
              <div>
                <div style={filterLabel}>{t("Scan type")}</div>
                <select value={visitFilter.scanType} onChange={(e) => setVisitFilter({ ...visitFilter, scanType: e.target.value })} style={filterInp}>
                  <option value="">{t("All scan types")}</option>
                  {patientScanTypes.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </div>
              {(visitFilter.from || visitFilter.to || visitFilter.scanType) && (
                <button onClick={() => setVisitFilter({ from: "", to: "", scanType: "" })} style={{ ...smallBtn, height: 32 }}>
                  {t("Clear")}
                </button>
              )}
            </div>
          )}

          {visits.length === 0 && <p style={{ color: theme.gray, fontSize: 14 }}>{t("No visits yet.")}</p>}
          {visits.length > 0 && filteredVisits.length === 0 && (
            <p style={{ color: theme.gray, fontSize: 14 }}>{t("No scans match this filter.")}</p>
          )}
          {filteredVisits.map((v) => (
            // Anchored and highlighted so a link that names a visit lands on
            // that visit. Arriving from a card review onto a record with
            // fifteen scans and having to find the right one by eye is how the
            // wrong payment gets approved.
            <div
              key={v.id}
              id={`visit-${v.id}`}
              style={{
                borderBottom: "1px solid #f0f0f0",
                padding: "12px 0",
                ...(highlightVisitId === v.id
                  ? { background: "#fffaf0", boxShadow: (isAr ? "inset -3px 0 0 " : "inset 3px 0 0 ") + theme.gold, paddingInlineStart: 12, borderRadius: 6 }
                  : null),
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 11, fontWeight: 700, padding: "3px 10px", borderRadius: 999, background: theme.goldLight, color: theme.navy, whiteSpace: "nowrap" }}>
                  {formatVisitDateTime(v.exam_date, v.exam_time)}
                </span>
                <span style={{ fontWeight: 600, color: theme.navy }}>{(v.scan_types || []).join(", ")}</span>
              </div>
              <div style={{ fontSize: 12, color: theme.gray, marginTop: 4 }}>
                {v.branches?.name || "—"} · {isAr && v.payment_status === "pending" ? t("Pending payment") : tCode(v.payment_status)}
                {v.payment_status === "partial" && v.amount_due != null && (
                  <span style={{ color: "#b45309", fontWeight: 700 }}> · {t("Pending: {amount} EGP", { amount: (Number(v.amount_due) - Number(v.amount_paid || 0)).toFixed(2) })}</span>
                )}
              </div>
              {Number(v.amount_paid) > 0 && (
                <div style={{ fontSize: 12, color: theme.gray, marginTop: 2 }}>
                  {t("Paid: {amount} EGP", { amount: Number(v.amount_paid).toFixed(2) })}
                  {(v.visit_payments || []).length > 0 && (
                    <> · {[...new Set((v.visit_payments || []).map((p) => p.payment_method))].map((m) => t(m)).join(" + ")}</>
                  )}
                  {/* A card payment is only a claim until the matching charge
                      is found in Paymob, so the proof is shown next to it:
                      which card was used and what the gateway kept. */}
                  {(v.visit_payments || []).map((p) => (
                    <PaymentProof key={`proof-${p.id}`} payment={p} onRecheck={recheckCards} recheckState={recheck} />
                  ))}
                  {/* Admin only. A payment cannot be edited by anyone - this
                      corrects the method and records who changed it and why,
                      leaving the original method on the record. */}
                  {isAdmin && (v.visit_payments || []).length > 0 && (
                    <>
                      {" "}
                      <button
                        onClick={() => setFixMethodFor(fixMethodFor === v.id ? null : v.id)}
                        style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: theme.gold, fontSize: 12, fontWeight: 700, textDecoration: "underline" }}
                      >
                        {t("Correct method")}
                      </button>
                    </>
                  )}
                </div>
              )}
              {fixMethodFor === v.id && (
                <CorrectPaymentMethod
                  payments={v.visit_payments || []}
                  profile={profile}
                  onClose={() => setFixMethodFor(null)}
                  onSaved={() => { setFixMethodFor(null); load(); }}
                />
              )}
              {v.doctor_id && (
                <div style={{ fontSize: 12, color: theme.gray, marginTop: 2 }}>
                  {v.doctors?.clinic_code && <>{t("Clinic Code")}: {v.doctors.clinic_code} · </>}
                  {v.doctors?.name ? t("Referred by: {name}", { name: doctorLabel(v.doctors.name) }) : t("Walk-in, no referring doctor")}
                </div>
              )}
              {v.doctors?.id && (
                <a
                  href={`/dashboard/doctors/${v.doctors.id}`}
                  style={{ display: "inline-block", marginTop: 6, marginInlineEnd: 14, fontSize: 11, fontWeight: 700, color: theme.navy, textDecoration: "none" }}
                  title={t("Open {name}'s page", { name: doctorLabel(v.doctors.name) })}
                >
                  {doctorLabel(v.doctors.name)} {isAr ? "←" : "→"}
                </a>
              )}
              {(visitFolders[v.id] || patient.drive_folder_id) && (
                <a
                  href={`https://drive.google.com/drive/folders/${visitFolders[v.id] || patient.drive_folder_id}`}
                  target="_blank"
                  rel="noreferrer"
                  style={{ display: "inline-block", marginTop: 6, fontSize: 11, fontWeight: 700, color: theme.gold, textDecoration: "none" }}
                  title={visitFolders[v.id] ? t("Open this visit's Drive folder") : t("This visit has no folder of its own yet - opens the patient folder")}
                >
                  {visitFolders[v.id] ? t("Open Drive folder for this visit") : t("Open patient Drive folder")} {isAr ? "\u2190" : "\u2192"}
                </a>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                <StageTable
                  rows={[
                    {
                      label: "Paid",
                      // Paid was never given its own owner column - the payment
                      // record already carries who took the money, so it is read
                      // from there rather than duplicated onto the visit.
                      active: v.payment_status === "paid",
                      timestamp: v.paid_at || v.visit_payments?.[0]?.created_at,
                      byName: v.visit_payments?.[0]?.created_by_name,
                    },
                    // The middle of the timeline is whatever this scan type is
                    // configured to go through, in its own order, with its own
                    // names. It used to be the same three rows for every visit.
                    ...visitSteps(v).map((st, i, all) => {
                      const legacy = st.legacy_field;
                      const prog = stepProgress.find((x) => x.visit_id === v.id && x.step_id === st.id);
                      const active = legacy ? !!v[legacy] : !!prog?.done;
                      const timestamp = legacy ? v[`${legacy}_at`] : prog?.done_at;
                      const byName = legacy ? v[`${legacy}_by_name`] : prog?.done_by_name;
                      // A step's clock starts when the one before it finished,
                      // which is when the work could actually have begun. The
                      // first step counts from the visit itself.
                      const prev = i > 0 ? all[i - 1] : null;
                      const prevDone = prev
                        ? prev.legacy_field
                          ? v[`${prev.legacy_field}_at`]
                          : stepProgress.find((x) => x.visit_id === v.id && x.step_id === prev.id)?.done_at
                        : null;
                      return {
                        startedAt: prevDone || v.created_at,
                        label: st.name,
                        active,
                        timestamp,
                        byName,
                        target: st.target_minutes,
                        onClick: () =>
                          legacy ? toggleStage(v, legacy) : toggleCustomStep(v, st, !!prog?.done),
                      };
                    }),
                    {
                      label: "Invoice Generated",
                      active: (v.invoices || []).length > 0,
                      timestamp: v.invoices?.[0]?.created_at,
                      byName: v.invoices?.[0]?.created_by_name,
                    },
                  ]}
                />
              </div>
              {/* Only shown for a visit that actually went through the CBCT
                  gateway (Orthanc worklist) - most visits never set
                  dicom_worklist_status at all, and this stays hidden for them
                  rather than showing four permanently-empty circles. */}
              {v.dicom_worklist_status && (
                <div style={{ marginTop: 6 }}>
                  <div style={{ fontSize: 10, fontWeight: 700, color: "#8A8694", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 2 }}>
                    {t("CBCT Gateway")}
                  </div>
                  <StageTable rows={gatewayRows(v, gatewayLog[v.id])} />
                </div>
              )}
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
                <span style={{ fontSize: 11, color: theme.gray, fontWeight: 600 }}>{t("Assigned to:")}</span>
                {isAdmin ? (
                  <select
                    value={v.assigned_employee_id || ""}
                    onChange={(e) => reassignEmployee(v, e.target.value)}
                    style={{ fontSize: 12, padding: "4px 8px", borderRadius: 6, border: "1px solid #ddd", color: theme.navy }}
                  >
                    <option value="">{t("Unassigned")}</option>
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id}>{emp.name}</option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: 12, color: theme.navy, fontWeight: 600 }}>{v.employees?.name || t("Unassigned")}</span>
                )}
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "center" }}>
                <button onClick={() => handleScanWhatsApp(v)} style={smallBtn}>{t("Send Scan WhatsApp")}</button>
                <button onClick={() => handleGenerateInvoice(v)} style={smallBtn}>{t("Generate Invoice")}</button>
                <button onClick={() => setEditingVisit(v)} style={smallBtn}>{t("Edit Visit")}</button>
                {isAdmin && (
                  <button onClick={() => handleDeleteVisit(v)} style={{ ...smallBtn, color: "#ba1a1a", borderColor: "#ba1a1a" }}>
                    {t("Delete Visit")}
                  </button>
                )}
                <WhatsAppDropdown
                  label={t("Send WhatsApp Patient")}
                  buttonStyle={smallBtn}
                  options={[
                    { label: t("Greeting"), onClick: () => sendPatientWhatsApp(v, "greeting") },
                    { label: t("Report"), onClick: () => sendPatientWhatsApp(v, "report") },
                    { label: t("Invoice"), onClick: () => sendPatientWhatsApp(v, "invoice") },
                    { label: t("Raw Data"), onClick: () => sendPatientWhatsApp(v, "raw_data") },
                    { label: t("Direct (empty)"), onClick: () => sendPatientWhatsApp(v, "direct") },
                  ]}
                />
                {/* Messages the referring doctor ON THIS VISIT - not the patient's
                    most recent doctor - so a patient referred by two clinics can
                    never have one clinic's case sent to the other. */}
                {v.doctors?.phone && (
                  <WhatsAppDropdown
                    label={t("Send WhatsApp Doctor")}
                    buttonStyle={smallBtn}
                    options={[
                      { label: t("Greeting"), onClick: () => sendDoctorWhatsApp(v, "greeting") },
                      { label: t("Report"), onClick: () => sendDoctorWhatsApp(v, "report") },
                      { label: t("Invoice"), onClick: () => sendDoctorWhatsApp(v, "invoice") },
                      { label: t("Raw Data"), onClick: () => sendDoctorWhatsApp(v, "raw_data") },
                      { label: t("Direct (empty)"), onClick: () => sendDoctorWhatsApp(v, "direct") },
                    ]}
                  />
                )}
                {v.payment_status !== "paid" && (
                  <button
                    onClick={() => {
                      setPayingVisitId(payingVisitId === v.id ? null : v.id);
                      setPaymentError("");
                    }}
                    style={{ ...smallBtn, background: theme.gold, color: theme.navy, fontWeight: 700, border: "none" }}
                  >
                    {t("Log Payment")}
                  </button>
                )}
              </div>
              {payingVisitId === v.id && (
                <div style={{ background: "#faf9fb", borderRadius: 10, padding: 12, marginTop: 10, display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
                  <div>
                    <div style={{ fontSize: 10, color: "#48464E", fontWeight: 600, marginBottom: 3 }}>{t("Amount")}</div>
                    <input
                      value={paymentForm.amount}
                      onChange={(e) => setPaymentForm({ ...paymentForm, amount: e.target.value })}
                      placeholder="0.00"
                      style={{ width: 100, padding: "7px 8px", borderRadius: 6, border: "1px solid #ddd", fontSize: 13 }}
                    />
                  </div>
                  <div>
                    <div style={{ fontSize: 10, color: "#48464E", fontWeight: 600, marginBottom: 3 }}>{t("Method")}</div>
                    <select
                      value={paymentForm.method}
                      onChange={(e) => setPaymentForm({ ...paymentForm, method: e.target.value })}
                      style={{ padding: "7px 8px", borderRadius: 6, border: "1px solid #ddd", fontSize: 13 }}
                    >
                      {PAYMENT_METHODS.map((m) => (
                        <option key={m} value={m}>{t(m)}</option>
                      ))}
                    </select>
                  </div>
                  <button onClick={() => logPayment(v)} disabled={paymentSaving} style={{ padding: "8px 16px", borderRadius: 6, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, cursor: "pointer", fontSize: 12 }}>
                    {paymentSaving ? t("Saving...") : t("Confirm")}
                  </button>
                  {paymentError && <p style={{ color: "#ba1a1a", fontSize: 12, width: "100%", margin: 0 }}>{t(paymentError)}</p>}
                </div>
              )}

              {/* Files belonging to THIS visit specifically, right after its
                  card - the patient's files are no longer only in one long
                  list further down the page. Matched on the real visit_id
                  the API now returns per file, not a Drive folder-name guess. */}
              {(() => {
                const visitFiles = files.filter((f) => f.visitId === v.id);
                if (!visitFiles.length) return null;
                return (
                  <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid #f0f0f3" }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: theme.gray, marginBottom: 8, textTransform: "uppercase", letterSpacing: 0.5 }}>
                      {t("Files for this visit ({n})", { n: visitFiles.length })}
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: 12 }}>
                      {visitFiles.map((f) => <FileCard key={f.id} f={f} />)}
                    </div>
                  </div>
                );
              })()}
            </div>
          ))}
        </div>

        <div style={{ background: "#fff", borderRadius: 16, padding: 24, boxShadow: "0 4px 20px rgba(39,33,77,0.06)" }}>
          <h3 style={{ color: theme.navy, marginTop: 0 }}>{t("Quick Actions")}</h3>
          <div
            onDragOver={(e) => { e.preventDefault(); if (!uploading) setDragActive(true); }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            style={{
              border: `2px dashed ${dragActive ? theme.gold : "#dcdce3"}`,
              background: dragActive ? "#fffaf0" : "#fbfbfc",
              borderRadius: 10,
              padding: "22px 14px",
              textAlign: "center",
              marginBottom: 10,
              transition: "background 0.15s, border-color 0.15s",
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 700, color: theme.navy }}>
              {dragActive ? t("Drop to upload") : t("Drag & drop files here")}
            </div>
            <div style={{ fontSize: 11, color: theme.gray, marginTop: 4 }}>
              {t("One file or many - you pick the upload type next")}
            </div>
          </div>
          <label style={{ ...actionBtn, display: "block", textAlign: "center", opacity: uploading ? 0.6 : 1, background: theme.gold, color: theme.navy, position: "relative", overflow: "hidden" }}>
            {uploading && (
              <div style={{ position: "absolute", inset: 0, insetInlineStart: 0, width: `${uploadProgress}%`, background: "rgba(255,255,255,0.35)", transition: "width 0.15s linear" }} />
            )}
            <span style={{ position: "relative" }}>{uploading ? t("Uploading... {pct}%", { pct: uploadProgress }) : t("Upload Scan Files")}</span>
            <input type="file" multiple onChange={handleFilePicked} disabled={uploading} style={{ display: "none" }} />
          </label>
          {uploading && batchStatus && (
            <p style={{ fontSize: 11, color: theme.gray, margin: "0 0 10px", textAlign: "center" }}>{batchStatus}</p>
          )}
          <p style={{ fontSize: 12, color: theme.gray, marginTop: 12 }}>
            {t("Files upload directly into this patient's Drive folder, nested under their referring doctor automatically if one is assigned.")}
          </p>
        </div>
      </div>

      {whatsAppPicker && (
        <ScanPickerModal
          visits={visits}
          onClose={() => setWhatsAppPicker(false)}
          onPick={(v) => {
            setWhatsAppPicker(false);
            handleScanWhatsApp(v);
          }}
        />
      )}

      {showAddScan && (
        <AddScanModal
          patient={patient}
          onClose={() => setShowAddScan(false)}
          onSaved={() => {
            setShowAddScan(false);
            load();
          }}
        />
      )}

      {editingVisit && (
        <EditVisitModal
          visit={editingVisit}
          isAdmin={isAdmin}
          onClose={() => setEditingVisit(null)}
          onSaved={() => {
            setEditingVisit(null);
            load();
          }}
        />
      )}

      {pendingFiles.length > 0 && (
        <FileTypeModal
          fileName={
            pendingFiles.length === 1
              ? pendingFiles[0].name
              : t("{n} files", { n: pendingFiles.length })
          }
          visits={visits}
          onClose={() => setPendingFiles([])}
          onPick={(type, visitId) => handleFileUpload(type, visitId)}
        />
      )}

      <div style={{ background: "#fff", borderRadius: 16, padding: 24, marginTop: 24, boxShadow: "0 4px 20px rgba(39,33,77,0.06)" }}>
        <h3 style={{ color: theme.navy, marginTop: 0 }}>{t("Patient Files")}</h3>
        {files.length === 0 && <p style={{ color: theme.gray, fontSize: 14 }}>{t("No files uploaded yet.")}</p>}
        {(() => {
          // Reorganized patients have files tagged with which visit subfolder they
          // came from (groupLabel like "2026-08-18__e8345e4c") - render those under
          // a readable visit heading. Ungrouped (groupLabel null) files - patients
          // not yet reorganized - render in the original flat grid, unchanged.
          const ungrouped = files.filter((f) => !f.groupLabel);
          const groups = {};
          for (const f of files) {
            if (f.groupLabel) (groups[f.groupLabel] = groups[f.groupLabel] || []).push(f);
          }
          const FileGrid = ({ items }) => (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: 12 }}>
              {items.map((f) => <FileCard key={f.id} f={f} />)}
            </div>
          );
          return (
            <>
              {ungrouped.length > 0 && <FileGrid items={ungrouped} />}
              {Object.entries(groups).map(([label, items]) => {
                const dateStr = label.split("__")[0];
                const niceDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
                  ? new Date(dateStr).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })
                  : label;
                return (
                  <div key={label} style={{ marginTop: ungrouped.length > 0 || label !== Object.keys(groups)[0] ? 20 : 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: theme.gray, marginBottom: 8, textTransform: "uppercase", letterSpacing: 0.5 }}>
                      {t("Visit — {date}", { date: niceDate })}
                    </div>
                    <FileGrid items={items} />
                  </div>
                );
              })}
            </>
          );
        })()}
      </div>
    </div>
  );
}

function FileTypeModal({ fileName, visits, onClose, onPick }) {
  const { t } = useT();
  // Default to the most recent visit - the common case (upload right after
  // today's scan) needs zero extra clicks. Staff can switch it for a late or
  // retroactive upload against an earlier visit.
  const [visitId, setVisitId] = useState(visits?.[0]?.id || "");
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(18,11,56,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 70, padding: 20 }}>
      <div style={{ background: "#fff", borderRadius: 16, padding: 26, width: 340 }}>
        <h3 style={{ margin: "0 0 4px", color: theme.navy, fontSize: 16 }}>{t("What is this file?")}</h3>
        <p style={{ fontSize: 12, color: theme.gray, marginTop: 0, marginBottom: 16, wordBreak: "break-all" }}>{fileName}</p>
        {visits && visits.length > 0 && (
          <div style={{ marginBottom: 16 }}>
            <label style={{ display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 }}>{t("Which visit is this for?")}</label>
            <select
              value={visitId}
              onChange={(e) => setVisitId(e.target.value)}
              style={{ width: "100%", padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", fontSize: 13, boxSizing: "border-box" }}
            >
              {visits.map((v, i) => (
                <option key={v.id} value={v.id}>
                  {formatVisitDate(v.exam_date)} — {(v.scan_types || []).join(", ")}{i === 0 ? ` ${t("(most recent)")}` : ""}
                </option>
              ))}
            </select>
          </div>
        )}
        <div style={{ display: "grid", gap: 8 }}>
          {[
            { key: "raw_data", label: "Raw Scan Data", note: "DICOM set — marks Raw Data Uploaded and Scanned" },
            { key: "images", label: "Scan Images", note: "JPG/PNG of the scan — marks Scanned" },
            { key: "report", label: "Report", note: "marks Report Done" },
            { key: "photos", label: "Photos", note: "clinical or intra-oral photos" },
            { key: "other", label: "Other / Export", note: "anything else" },
          ].map((ft) => (
            <button key={ft.key} onClick={() => onPick(ft.key, visitId)}
              style={{ ...actionBtn, background: ft.key === "raw_data" ? theme.gold : "#fff", color: theme.navy, textAlign: "start", border: `1px solid ${ft.key === "raw_data" ? theme.gold : "#ddd"}` }}>
              {t(ft.label)} <span style={{ fontWeight: 400, fontSize: 11 }}>— {t(ft.note)}</span>
            </button>
          ))}
        </div>
        <button onClick={onClose} style={{ marginTop: 12, background: "none", border: "none", color: theme.gray, fontSize: 12, cursor: "pointer" }}>{t("Cancel")}</button>
      </div>
    </div>
  );
}

function ScanPickerModal({ visits, onClose, onPick }) {
  const { t, tCode, isAr } = useT();
  return (
    <Modal title={t("Which scan is this message about?")} onClose={onClose}>
      <p style={{ fontSize: 12, color: theme.gray, marginTop: -8, marginBottom: 14 }}>
        {visits.length === 1 ? t("This patient has 1 scan on record. Pick the one to reference.") : t("This patient has {n} scans on record. Pick the one to reference.", { n: visits.length })}
      </p>
      <div style={{ display: "grid", gap: 8, maxHeight: 320, overflowY: "auto" }}>
        {visits.map((v) => (
          <button
            key={v.id}
            onClick={() => onPick(v)}
            style={{
              textAlign: "start",
              padding: 12,
              borderRadius: 8,
              border: "1px solid #eee",
              background: "#fff",
              cursor: "pointer",
            }}
          >
            <div style={{ fontWeight: 700, color: theme.navy, fontSize: 13 }}>{(v.scan_types || []).join(", ") || "—"}</div>
            <div style={{ fontSize: 11, color: theme.gray, marginTop: 2 }}>
              {formatVisitDateTime(v.exam_date, v.exam_time)} · {v.doctors?.name || t("Walk-in")} · {isAr && v.payment_status === "pending" ? t("Pending payment") : tCode(v.payment_status)}
            </div>
          </button>
        ))}
      </div>
    </Modal>
  );
}

// The clinic's own clock. new Date().toISOString() is UTC, which in Cairo
// rolls the date over three hours early - a 10pm scan would save as tomorrow.
function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function nowLocalTime() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function AddScanModal({ patient, onClose, onSaved }) {
  const { t } = useT();
  const { profile } = usePermissions();
  const [branches, setBranches] = useState([]);
  const [examTypes, setExamTypes] = useState([]);
  const [doctorQuery, setDoctorQuery] = useState("");
  const [doctorResults, setDoctorResults] = useState([]);
  const [selectedDoctor, setSelectedDoctor] = useState(null);
  const [walkIn, setWalkIn] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const [form, setForm] = useState({
    branch_id: "",
    scan_type_ids: [],
    discount_on: false,
    discount_pct: 0,
    discount_reason: "",
    discount_reason_other: "",
    payment_method: "Cash",
    amount_paid: "",
    notes: "",
  });

  useEffect(() => {
    supabase.from("branches").select("id, name").eq("is_active", true).then(({ data }) => setBranches(data || []));
    supabase.from("exam_types").select("id, name, price, category").eq("is_active", true).order("name").then(({ data }) => setExamTypes(data || []));
  }, []);

  useEffect(() => {
    if (!doctorQuery) {
      setDoctorResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      const { data } = await supabase
        .from("doctors")
        .select("id, name, clinic_name, clinic_code, discount_pct, special_note")
        .or(`name.ilike.%${doctorQuery}%,clinic_code.ilike.%${doctorQuery}%`)
        .limit(8);
      setDoctorResults(data || []);
    }, 300);
    return () => clearTimeout(timer);
  }, [doctorQuery]);

  function toggleScan(id) {
    setForm((f) => ({
      ...f,
      scan_type_ids: f.scan_type_ids.includes(id) ? f.scan_type_ids.filter((x) => x !== id) : [...f.scan_type_ids, id],
    }));
  }

  function selectDoctor(d) {
    setSelectedDoctor(d);
    setDoctorResults([]);
    setForm((f) => ({
      ...f,
      discount_on: true,
      discount_pct: 20,
      discount_reason: "Referred Patient",
      notes: d.special_note ? (f.notes ? f.notes + " | " + d.special_note : d.special_note) : f.notes,
    }));
  }

  const selectedExams = examTypes.filter((e) => form.scan_type_ids.includes(e.id));
  const sumBeforeDiscount = selectedExams.reduce((s, e) => s + (Number(e.price) || 0), 0);
  const discountPct = form.discount_on ? Number(form.discount_pct) || 0 : 0;
  const discountAmount = sumBeforeDiscount * (discountPct / 100);
  const sumAfterDiscount = sumBeforeDiscount - discountAmount;
  // A brand-new scan has no prior payments. This previously read visit.amount_paid,
  // copied from EditVisitModal, but AddScanModal has no `visit` prop - so it threw
  // ReferenceError on render and the page died with "a client-side exception".
  const alreadyPaid = 0;
  // Reflects the amount due as it stands with whatever's currently selected
  // in this form (scan types, discount), not the visit's stored amount_due -
  // if those are being changed in this same edit, "remaining" should answer
  // "remaining after this edit goes through", not the pre-edit number.
  const projectedNewPayment = Number(form.new_payment_amount) || 0;
  const remainingForSettlement = sumAfterDiscount - alreadyPaid - projectedNewPayment;

  const examsByCategory = CATEGORY_ORDER.map((cat) => ({
    key: cat,
    label: CATEGORY_LABELS[cat],
    items: examTypes.filter((e) => (e.category || "misc") === cat),
  })).filter((c) => c.items.length > 0);

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    if (!walkIn && !selectedDoctor) {
      setError('Select a referring doctor, or check "Walk-in, no referring doctor."');
      return;
    }
    if (form.scan_type_ids.length === 0) {
      setError("Select at least one scan type.");
      return;
    }
    setSaving(true);
    // Wrapped so the button always comes back. Without this, anything that
    // threw or stalled left it reading "Saving..." forever while the visit had
    // in fact been written - which is precisely how the same scan came to be
    // recorded twice.
    try {
    const scanNames = selectedExams.map((e) => e.name);
    const finalReason = form.discount_reason === "Other" ? form.discount_reason_other : form.discount_reason;

    const { data: newVisit, error: vErr } = await supabase
      .from("visits")
      .insert({
        patient_id: patient.id,
        doctor_id: walkIn ? null : selectedDoctor?.id,
        branch_id: form.branch_id || null,
        scan_types: scanNames,
        // Written alongside the names so the edit form can re-open this visit
        // by id rather than by string match. Renaming a scan type in Settings
        // must never retroactively break a saved visit again.
        exam_type_ids: selectedExams.map((e) => e.id),
        // Left blank means the scan is happening now, which is the normal
        // case at a counter. Sending null instead overrode the column's own
        // CURRENT_DATE default and saved a visit reading "No date recorded".
        exam_date: form.exam_date || todayLocal(),
        exam_time: form.exam_time || nowLocalTime(),
        // `sumAfterDiscount || null` turned a fully-discounted visit (0) into
        // NULL, which then read as "no amount set" and stayed pending forever.
        // Zero is a real, settled amount.
        amount_due: sumAfterDiscount,
        payment_status: sumAfterDiscount <= 0 ? "paid" : "pending",
        discount_pct: discountPct,
        discount_reason: form.discount_on ? finalReason : null,
        notes: form.notes || null,
      })
      .select("id")
      .single();

    if (vErr) {
      // The database refuses an identical visit saved moments earlier, so a
      // resubmit after a stalled screen is reported plainly rather than
      // silently duplicating the record.
      setError(vErr.message);
      return;
    }

    await syncPatientLastVisitDate(supabase, patient.id);

    // amount_paid/payment_status are no longer set directly - logging a payment
    // split here (if any amount was entered) lets the database trigger compute
    // them, the same source of truth used for every future payment on this visit.
    const paidNow = Number(form.amount_paid) || 0;
    if (paidNow > 0) {
      const { error: pErr } = await supabase.from("visit_payments").insert({
        visit_id: newVisit.id,
        amount: paidNow,
        payment_method: form.payment_method,
        created_by_id: profile?.id || null,
        created_by_name: profile?.name || null,
      });
      if (!pErr) verifyPaymentSoon(form.payment_method);
      if (pErr) {
        setError(tx("Scan was created, but recording the payment failed: {error}", { error: tx(pErr.message) }));
        return;
      }
    }

    onSaved();
    } catch (err) {
      console.error("Saving the scan failed", err);
      setError(
        tx(err?.message || "Something went wrong while saving.") +
          " " + tx("Refresh the patient before trying again - the scan may already have been saved.")
      );
    } finally {
      // Runs on every path, including the early returns above.
      setSaving(false);
    }
  }

  return (
    <Modal title={t("Add New Scan — {name}", { name: patient.name })} onClose={onClose} wide>
      <form onSubmit={handleSubmit}>
        <FieldLabel>{t("Visit Date & Time")}</FieldLabel>
        <div style={{ display: "flex", gap: 8 }}>
          <input
            type="date"
            style={{ ...inp, flex: 1 }}
            value={form.exam_date}
            onChange={(e) => setForm({ ...form, exam_date: e.target.value })}
          />
          <input
            type="time"
            style={{ ...inp, width: 130 }}
            value={form.exam_time}
            onChange={(e) => setForm({ ...form, exam_time: e.target.value })}
          />
        </div>

        <FieldLabel>{t("Branch")}</FieldLabel>
        <select style={inp} value={form.branch_id} onChange={(e) => setForm({ ...form, branch_id: e.target.value })}>
          <option value="">{t("Select branch")}</option>
          {branches.map((b) => (
            <option key={b.id} value={b.id}>{b.name}</option>
          ))}
        </select>

        <FieldLabel>{t("Scan Type (select multiple)")}</FieldLabel>
        {examsByCategory.map((cat) => (
          <div key={cat.key} style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 10, fontWeight: 700, color: theme.gold, marginBottom: 5 }}>{t(cat.label)}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {cat.items.map((ex) => {
                const active = form.scan_type_ids.includes(ex.id);
                return (
                  <button
                    type="button"
                    key={ex.id}
                    onClick={() => toggleScan(ex.id)}
                    style={{
                      padding: "5px 10px",
                      borderRadius: 999,
                      fontSize: 11,
                      border: `1px solid ${active ? theme.gold : "#ddd"}`,
                      background: active ? theme.goldLight : "#fff",
                      color: theme.navy,
                      cursor: "pointer",
                    }}
                  >
                    {ex.name} {ex.price ? `— ${t("{amount} EGP", { amount: formatMoney(ex.price) })}` : ""}
                  </button>
                );
              })}
            </div>
          </div>
        ))}

        <FieldLabel>{t("Referring Doctor")}</FieldLabel>
        <input
          style={inp}
          disabled={walkIn}
          value={selectedDoctor ? `${selectedDoctor.name} (${selectedDoctor.clinic_code})` : doctorQuery}
          onChange={(e) => {
            setSelectedDoctor(null);
            setDoctorQuery(e.target.value);
          }}
          placeholder={t("Search doctor by name or clinic code...")}
        />
        {doctorResults.length > 0 && !selectedDoctor && (
          <div style={{ border: "1px solid #eee", borderRadius: 8, marginTop: 4, marginBottom: 8 }}>
            {doctorResults.map((d) => (
              <div key={d.id} onClick={() => selectDoctor(d)} style={{ padding: 8, cursor: "pointer", fontSize: 12 }}>
                {d.name} — {d.clinic_name} ({d.clinic_code})
              </div>
            ))}
          </div>
        )}
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, margin: "8px 0 16px" }}>
          <input type="checkbox" checked={walkIn} onChange={(e) => { setWalkIn(e.target.checked); setSelectedDoctor(null); }} />
          {t("Walk-in (no referring doctor)")}
        </label>

        <div style={{ background: "#faf9fb", borderRadius: 10, padding: 12, marginBottom: 14 }}>
          <TotalRow label={t("Sum Before Discount")} value={sumBeforeDiscount} />
          {discountPct > 0 && <TotalRow label={t("Discount ({pct}%)", { pct: discountPct })} value={-discountAmount} negative />}
          <TotalRow label={t("Amount Due")} value={sumAfterDiscount} bold />
        </div>

        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginBottom: 10 }}>
          <input type="checkbox" checked={form.discount_on} onChange={(e) => setForm({ ...form, discount_on: e.target.checked })} />
          {t("Apply Discount")}
        </label>
        {form.discount_on && (
          <div style={{ display: "flex", gap: 10 }}>
            <div style={{ flex: 1 }}>
              <FieldLabel>{t("Discount %")}</FieldLabel>
              <input
                type="number"
                style={inp}
                value={form.discount_pct}
                onChange={(e) => {
                  const val = e.target.value;
                  const overCap = Number(val) > 20 && form.discount_reason === "Referred Patient";
                  setForm({ ...form, discount_pct: val, discount_reason: overCap ? "" : form.discount_reason });
                }}
              />
            </div>
            <div style={{ flex: 1 }}>
              <FieldLabel>{t("Reason")}</FieldLabel>
              <select style={inp} value={form.discount_reason} onChange={(e) => setForm({ ...form, discount_reason: e.target.value })}>
                <option value="">{t("Select...")}</option>
                {DISCOUNT_REASONS.map((r) => (
                  <option key={r} value={r} disabled={r === "Referred Patient" && Number(form.discount_pct) > 20}>
                    {t(r)}{r === "Referred Patient" && Number(form.discount_pct) > 20 ? ` ${t("(max 20%)")}` : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        <div style={{ display: "flex", gap: 10 }}>
          <div style={{ flex: 1 }}>
            <FieldLabel>{t("Payment Method")}</FieldLabel>
            <select style={inp} value={form.payment_method} onChange={(e) => setForm({ ...form, payment_method: e.target.value })}>
              {PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>{t(m)}</option>
              ))}
            </select>
          </div>
          <div style={{ flex: 1 }}>
            <FieldLabel>{t("Amount Paid")}</FieldLabel>
            <input style={inp} value={form.amount_paid} onChange={(e) => setForm({ ...form, amount_paid: e.target.value })} placeholder="0.00" />
          </div>
        </div>
        <p style={{ fontSize: 11, color: theme.gray, margin: "4px 0 0" }}>
          {t("Payment status is set automatically from the amount entered above compared to the total due - no need to pick it manually.")}
        </p>

        {error && <p style={{ color: "#ba1a1a", fontSize: 13 }}>{t(error)}</p>}
        <button type="submit" disabled={saving} style={{ ...actionBtn, marginTop: 6 }}>
          {saving ? t("Saving...") : t("Add Scan")}
        </button>
      </form>
    </Modal>
  );
}

function EditVisitModal({ visit, isAdmin, onClose, onSaved }) {
  const { t } = useT();
  const { profile } = usePermissions();
  const [branches, setBranches] = useState([]);
  const [examTypes, setExamTypes] = useState([]);
  const [doctorQuery, setDoctorQuery] = useState("");
  const [doctorResults, setDoctorResults] = useState([]);
  const [selectedDoctor, setSelectedDoctor] = useState(null);
  const [walkIn, setWalkIn] = useState(!visit.doctor_id);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  // Scan type names on this visit that match no exam_type at all (renamed or
  // removed since). Carried through the save untouched so editing an unrelated
  // field can't erase them from the record.
  const [legacyScanNames, setLegacyScanNames] = useState([]);
  const [initialScanIds, setInitialScanIds] = useState(null);
  const [recalcAmount, setRecalcAmount] = useState(false);
  // Payments already taken against this visit. The form only ever showed a
  // single "Already paid" total, so staff could not see WHAT had been taken,
  // WHEN, by which method or by whom - and one 480 EGP cash payment was
  // therefore recorded twice, leaving a 600 EGP visit showing 960 paid.
  const [existingPayments, setExistingPayments] = useState([]);

  const [form, setForm] = useState({
    exam_date: visit.exam_date || "",
    exam_time: (visit.exam_time || "").slice(0, 5),
    branch_id: visit.branch_id || "",
    scan_type_ids: [],
    discount_on: Number(visit.discount_pct) > 0,
    discount_pct: visit.discount_pct || 0,
    discount_reason: visit.discount_reason || "",
    discount_reason_other: "",
    notes: visit.notes || "",
    // New money coming in now (e.g. settling the remaining balance on a
    // partially-paid visit) is captured separately from every other field
    // here - it isn't a correction to the visit record itself, it's a new
    // payment event, and needs to be logged as its own visit_payments row
    // dated today rather than baked into the visit's stored totals.
    new_payment_amount: "",
    new_payment_method: "Cash",
  });

  useEffect(() => {
    async function init() {
      const [{ data: b }, { data: e }] = await Promise.all([
        supabase.from("branches").select("id, name").eq("is_active", true),
        // Deliberately NOT filtered to is_active here: a scan type that was
        // deactivated after this visit was recorded still needs to show as
        // ticked, otherwise editing the visit would quietly drop it. Inactive
        // ones are filtered out of the pick-list below, so they can be kept
        // but not newly added.
        supabase.from("exam_types").select("id, name, price, category, is_active").order("name"),
      ]);
      setBranches(b || []);
      // Match the visit's existing scan_types (stored as name strings) back to
      // exam_type ids, so the same checkboxes used at creation time can show
      // which ones are currently selected on this visit. Matched on the
      // normalized name, not the raw string - see normalizeScanName.
      const all = e || [];
      const byNorm = new Map();
      all.forEach((ex) => {
        const k = normalizeScanName(ex.name);
        // Prefer an active type when two rows normalize to the same name.
        if (!byNorm.has(k) || (ex.is_active && !byNorm.get(k).is_active)) byNorm.set(k, ex);
      });
      // Prefer the durable exam_type_ids link where the visit has one. It is
      // positionally aligned with scan_types, so index N of one describes the
      // same scan as index N of the other, and a null slot means that name
      // matched no exam type at backfill time. Falling back to the name match
      // covers visits saved before the column existed.
      const byId = new Map(all.map((ex) => [ex.id, ex]));
      const ids = visit.exam_type_ids;
      const matched = [];
      const unmatched = [];
      (visit.scan_types || []).forEach((n, i) => {
        const linked = Array.isArray(ids) && ids.length === (visit.scan_types || []).length ? byId.get(ids[i]) : null;
        const hit = linked || byNorm.get(normalizeScanName(n));
        if (hit) matched.push(hit);
        else unmatched.push(n);
      });
      const matchedIds = matched.map((ex) => ex.id);
      // Pick-list = everything currently active, plus any inactive type this
      // visit already uses so it stays visible and ticked.
      const visible = all.filter((ex) => ex.is_active || matchedIds.includes(ex.id));
      setExamTypes(visible);
      setLegacyScanNames(unmatched);
      // A visit carrying a scan type that no longer exists at all has no price
      // to recompute from, so recalculation is off by default there - the
      // stored amount stays authoritative until someone deliberately overrides
      // it. Never silently replace a correct figure with an incomplete one.
      // Recalculation is off until someone changes the scan types. Prices move,
      // and recomputing on open silently rewrote history: a visit taken at 480
      // when that scan cost 480 was rewritten to 600 simply because the price
      // had since gone up. The stored figure is what the patient was actually
      // charged.
      setInitialScanIds(matchedIds);
      setForm((f) => ({ ...f, scan_type_ids: matchedIds }));

      const { data: pays } = await supabase
        .from("visit_payments")
        .select("id, amount, payment_method, paid_at, created_by_name")
        .eq("visit_id", visit.id)
        .order("paid_at", { ascending: true });
      setExistingPayments(pays || []);

      if (visit.doctor_id) {
        const { data: d } = await supabase
          .from("doctors")
          .select("id, name, clinic_name, clinic_code, discount_pct, special_note")
          .eq("id", visit.doctor_id)
          .maybeSingle();
        if (d) setSelectedDoctor(d);
      }
      setLoaded(true);
    }
    init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!doctorQuery) {
      setDoctorResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      const { data } = await supabase
        .from("doctors")
        .select("id, name, clinic_name, clinic_code, discount_pct, special_note")
        .or(`name.ilike.%${doctorQuery}%,clinic_code.ilike.%${doctorQuery}%`)
        .limit(8);
      setDoctorResults(data || []);
    }, 300);
    return () => clearTimeout(timer);
  }, [doctorQuery]);

  function toggleScan(id) {
    setForm((f) => ({
      ...f,
      scan_type_ids: f.scan_type_ids.includes(id) ? f.scan_type_ids.filter((x) => x !== id) : [...f.scan_type_ids, id],
    }));
  }

  function selectDoctor(d) {
    setSelectedDoctor(d);
    setDoctorResults([]);
    // On a NEW visit, picking a doctor applies the standard 20% referral
    // discount. On an edit it must not: re-picking the doctor to correct a
    // typo would otherwise wipe whatever discount the visit actually carries
    // and replace it with 20% "Referred Patient". Only default it in when the
    // visit genuinely has no discount yet.
    setForm((f) =>
      Number(f.discount_pct) > 0 || f.discount_on
        ? f
        : { ...f, discount_on: true, discount_pct: 20, discount_reason: "Referred Patient" }
    );
  }

  const selectedExams = examTypes.filter((e) => form.scan_type_ids.includes(e.id));
  const sumBeforeDiscount = selectedExams.reduce((s, e) => s + (Number(e.price) || 0), 0);
  const discountPct = form.discount_on ? Number(form.discount_pct) || 0 : 0;
  const discountAmount = sumBeforeDiscount * (discountPct / 100);
  const sumAfterDiscount = sumBeforeDiscount - discountAmount;
  const scanTypesChanged =
    initialScanIds !== null &&
    (initialScanIds.length !== form.scan_type_ids.length ||
      initialScanIds.some((id) => !form.scan_type_ids.includes(id)));
  const storedAmountDue = Number(visit.amount_due) || 0;
  // What this edit will actually write. Recomputing from the ticked scan types
  // is right in the normal case, but wrong when the visit carries a scan type
  // that no longer exists - there the stored figure is the only correct one.
  const finalAmountDue = recalcAmount || scanTypesChanged ? sumAfterDiscount : storedAmountDue;
  const amountDiffers = Math.abs(finalAmountDue - storedAmountDue) > 0.01;
  const alreadyPaid = Number(visit.amount_paid) || 0;
  // Reflects the amount due as it stands with whatever's currently selected
  // in this form (scan types, discount), not the visit's stored amount_due -
  // if those are being changed in this same edit, "remaining" should answer
  // "remaining after this edit goes through", not the pre-edit number.
  const projectedNewPayment = Number(form.new_payment_amount) || 0;
  const remainingForSettlement = finalAmountDue - alreadyPaid - projectedNewPayment;

  const examsByCategory = CATEGORY_ORDER.map((cat) => ({
    key: cat,
    label: CATEGORY_LABELS[cat],
    items: examTypes.filter((e) => (e.category || "misc") === cat),
  })).filter((c) => c.items.length > 0);

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    if (!walkIn && !selectedDoctor) {
      setError('Select a referring doctor, or check "Walk-in, no referring doctor."');
      return;
    }
    if (form.scan_type_ids.length === 0 && legacyScanNames.length === 0) {
      setError("Select at least one scan type.");
      return;
    }
    setSaving(true);
    // Legacy names are appended back verbatim. They match no current exam_type,
    // so there is nothing to tick and nothing to price - but they are what the
    // visit actually was, and dropping them on an unrelated edit would corrupt
    // the record.
    const scanNames = [...selectedExams.map((ex) => ex.name), ...legacyScanNames];
    const finalReason = form.discount_reason === "Other" ? form.discount_reason_other : form.discount_reason;

    const requestedValues = {
      // Same rule as Add Scan: a cleared date means now, not unknown.
      exam_date: form.exam_date || todayLocal(),
      exam_time: form.exam_time || nowLocalTime(),
      scan_types: scanNames,
      // Positionally aligned with scan_types: a null tail entry marks a legacy
      // name that still maps to no exam type, so the two arrays stay the same
      // length and index N keeps describing the same scan.
      exam_type_ids: [...selectedExams.map((ex) => ex.id), ...legacyScanNames.map(() => null)],
      doctor_id: walkIn ? null : selectedDoctor?.id || null,
      branch_id: form.branch_id || null,
      amount_due: finalAmountDue || null,
      discount_pct: discountPct,
      discount_reason: form.discount_on ? finalReason : null,
      notes: form.notes || null,
    };
    const previousValues = {
      exam_date: visit.exam_date || null,
      exam_time: visit.exam_time || null,
      scan_types: visit.scan_types || [],
      doctor_id: visit.doctor_id || null,
      branch_id: visit.branch_id || null,
      amount_due: visit.amount_due,
      // Normalized the same way the form initializes discount_pct (null -> 0)
      // so a visit that never had a discount doesn't show a false "changed"
      // diff in Action Center just because null and 0 aren't the same value.
      discount_pct: visit.discount_pct || 0,
      discount_reason: visit.discount_reason,
      notes: visit.notes,
    };

    const newPaymentAmount = Number(form.new_payment_amount) || 0;
    if (newPaymentAmount < 0) {
      setError("Payment amount can't be negative.");
      setSaving(false);
      return;
    }
    // The database refuses this too, so nothing can slip through another
    // route - but caught here it reads as a sentence rather than a raised
    // exception, and it names the payments that are already recorded, which
    // is the thing the person needed to see before typing.
    if (newPaymentAmount > 0 && finalAmountDue > 0 && alreadyPaid + newPaymentAmount > finalAmountDue + 0.005) {
      setError(
        tx("This visit is charged {due} EGP and {paid} EGP has already been received. Only {left} EGP is still outstanding - check the payments listed above before adding another.", {
          due: finalAmountDue.toFixed(2),
          paid: alreadyPaid.toFixed(2),
          left: Math.max(finalAmountDue - alreadyPaid, 0).toFixed(2),
        })
      );
      setSaving(false);
      return;
    }

    if (isAdmin) {
      // Admin edits apply immediately - requiring admin to approve their own
      // edit would be a pointless, circular step.
      const { error: err } = await supabase.from("visits").update(requestedValues).eq("id", visit.id);
      if (err) {
        setSaving(false);
        setError(err.message);
        return;
      }
      if (newPaymentAmount > 0) {
        // Same shape as the existing quick Log Payment action: no paid_at
        // override, so it defaults to now() - the day the money actually
        // came in, not the visit's original date, which is what makes this
        // count correctly in today's cash-in-hand for whoever logged it.
        const { error: payErr } = await supabase.from("visit_payments").insert({
          visit_id: visit.id,
          amount: newPaymentAmount,
          payment_method: form.new_payment_method,
          created_by_id: profile?.id || null,
          created_by_name: profile?.name || null,
        });
        if (!payErr) verifyPaymentSoon(form.new_payment_method);
        if (payErr) {
          setSaving(false);
          setError(payErr.message);
          return;
        }
      }
      setSaving(false);
      logActivity({
        actorId: profile?.id,
        actorName: profile?.name,
        actorType: "admin",
        action: "visit_edited",
        entityType: "visit",
        entityId: visit.id,
        details: { previousValues, requestedValues, newPaymentAmount: newPaymentAmount || undefined },
      });
    } else {
      const { error: err } = await supabase.from("visit_edit_requests").insert({
        visit_id: visit.id,
        previous_values: previousValues,
        requested_values: requestedValues,
        requested_by_id: profile?.id || null,
        requested_by_name: profile?.name || null,
        // Held separately until an admin approves the request - the actual
        // visit_payments row (and the cash-ledger entry it auto-creates)
        // only gets created at that point, attributed back to this
        // requester, not whichever admin approves it later.
        pending_payment_amount: newPaymentAmount || null,
        pending_payment_method: newPaymentAmount > 0 ? form.new_payment_method : null,
      });
      setSaving(false);
      if (err) {
        setError(err.message);
        return;
      }
    }
    onSaved();
  }

  if (!loaded) {
    return (
      <Modal title={t("Edit Visit")} onClose={onClose} wide>
        <p style={{ color: theme.gray, fontSize: 13 }}>{t("Loading...")}</p>
      </Modal>
    );
  }

  return (
    <Modal title={t("Edit Visit")} onClose={onClose} wide>
      {!isAdmin && (
        <p style={{ fontSize: 12, background: "#fff8e1", color: "#8a6d00", padding: "10px 12px", borderRadius: 8, marginTop: 0, marginBottom: 14 }}>
          {t("This change will be sent to Action Center for admin approval - it won't apply until approved.")}
        </p>
      )}
      <form onSubmit={handleSubmit}>
        <FieldLabel>{t("Visit Date & Time")}</FieldLabel>
        <div style={{ display: "flex", gap: 8 }}>
          <input
            type="date"
            style={{ ...inp, flex: 1 }}
            value={form.exam_date}
            onChange={(e) => setForm({ ...form, exam_date: e.target.value })}
          />
          <input
            type="time"
            style={{ ...inp, width: 130 }}
            value={form.exam_time}
            onChange={(e) => setForm({ ...form, exam_time: e.target.value })}
          />
        </div>

        <FieldLabel>{t("Branch")}</FieldLabel>
        <select style={inp} value={form.branch_id} onChange={(e) => setForm({ ...form, branch_id: e.target.value })}>
          <option value="">{t("Select branch")}</option>
          {branches.map((b) => (
            <option key={b.id} value={b.id}>{b.name}</option>
          ))}
        </select>

        {legacyScanNames.length > 0 && (
          <div style={{ background: "#fff8e1", border: "1px solid #f0d58c", borderRadius: 8, padding: "10px 12px", margin: "12px 0" }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#8a6d00", marginBottom: 6 }}>
              {t("Scan types kept from the original record")}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
              {legacyScanNames.map((n) => (
                <span key={n} style={{ fontSize: 12, padding: "5px 10px", borderRadius: 8, background: "#fff", border: "1px solid #e0cf9a", color: theme.navy }}>
                  {n}
                </span>
              ))}
            </div>
            <p style={{ fontSize: 11, color: "#8a6d00", margin: "0 0 8px" }}>
              {t("These are no longer in the scan type list, so they have no price to recalculate from. They stay on the visit either way.")}
            </p>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#8a6d00" }}>
              <input type="checkbox" checked={recalcAmount} onChange={(e) => setRecalcAmount(e.target.checked)} />
              {t("Recalculate the amount due from the ticked scan types only")}
            </label>
          </div>
        )}

        <FieldLabel>{t("Scan Type (select multiple)")}</FieldLabel>
        {examsByCategory.map((cat) => (
          <div key={cat.key} style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 10, fontWeight: 700, color: theme.gray, textTransform: "uppercase", marginBottom: 4 }}>{t(cat.label)}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {cat.items.map((ex) => (
                <label
                  key={ex.id}
                  style={{
                    display: "flex", alignItems: "center", gap: 6, fontSize: 12, padding: "6px 10px", borderRadius: 8,
                    border: `1px solid ${form.scan_type_ids.includes(ex.id) ? theme.gold : "#ddd"}`,
                    background: form.scan_type_ids.includes(ex.id) ? theme.goldLight : "#fff", cursor: "pointer",
                  }}
                >
                  <input type="checkbox" checked={form.scan_type_ids.includes(ex.id)} onChange={() => toggleScan(ex.id)} />
                  {ex.name} <span style={{ color: theme.gray }}>({t("{amount} EGP", { amount: Number(ex.price).toFixed(0) })})</span>
                </label>
              ))}
            </div>
          </div>
        ))}

        <FieldLabel>{t("Referring Doctor")}</FieldLabel>
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginBottom: 8 }}>
          <input
            type="checkbox"
            checked={walkIn}
            onChange={(e) => {
              setWalkIn(e.target.checked);
              if (e.target.checked) setSelectedDoctor(null);
            }}
          />
          {t("Walk-in, no referring doctor")}
        </label>
        {!walkIn && (
          <>
            {selectedDoctor ? (
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 12px", borderRadius: 8, background: "#faf9fb", marginBottom: 8 }}>
                <span style={{ fontSize: 13, color: theme.navy, fontWeight: 600 }}>{selectedDoctor.name} - {selectedDoctor.clinic_name}</span>
                <button type="button" onClick={() => setSelectedDoctor(null)} style={{ fontSize: 12, color: theme.gray, background: "none", border: "none", cursor: "pointer" }}>{t("Change")}</button>
              </div>
            ) : (
              <>
                <input style={inp} value={doctorQuery} onChange={(e) => setDoctorQuery(e.target.value)} placeholder={t("Search doctor by name or clinic code")} />
                {doctorResults.map((d) => (
                  <div key={d.id} onClick={() => selectDoctor(d)} style={{ padding: "8px 12px", cursor: "pointer", borderBottom: "1px solid #f0f0f0", fontSize: 13 }}>
                    {d.name} - {d.clinic_name} ({d.clinic_code})
                  </div>
                ))}
              </>
            )}
          </>
        )}

        <div style={{ background: "#faf9fb", borderRadius: 8, padding: 12, margin: "10px 0" }}>
          <TotalRow label={t("Sum Before Discount")} value={sumBeforeDiscount} />
          {discountPct > 0 && <TotalRow label={t("Discount ({pct}%)", { pct: discountPct })} value={-discountAmount} negative />}
          <TotalRow label={t("Amount Due")} value={finalAmountDue} bold />
        </div>

        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginBottom: 10 }}>
          <input type="checkbox" checked={form.discount_on} onChange={(e) => setForm({ ...form, discount_on: e.target.checked })} />
          {t("Apply Discount")}
        </label>
        {form.discount_on && (
          <div style={{ display: "flex", gap: 10 }}>
            <div style={{ flex: 1 }}>
              <FieldLabel>{t("Discount %")}</FieldLabel>
              <input
                type="number"
                style={inp}
                value={form.discount_pct}
                onChange={(e) => {
                  const val = e.target.value;
                  const overCap = Number(val) > 20 && form.discount_reason === "Referred Patient";
                  setForm({ ...form, discount_pct: val, discount_reason: overCap ? "" : form.discount_reason });
                }}
              />
            </div>
            <div style={{ flex: 1 }}>
              <FieldLabel>{t("Reason")}</FieldLabel>
              <select style={inp} value={form.discount_reason} onChange={(e) => setForm({ ...form, discount_reason: e.target.value })}>
                <option value="">{t("Select...")}</option>
                {DISCOUNT_REASONS.map((r) => (
                  <option key={r} value={r} disabled={r === "Referred Patient" && Number(form.discount_pct) > 20}>
                    {t(r)}{r === "Referred Patient" && Number(form.discount_pct) > 20 ? ` ${t("(max 20%)")}` : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        <div style={{ background: "#faf9fb", borderRadius: 10, padding: "12px 14px", margin: "14px 0" }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: theme.gray, textTransform: "uppercase", marginBottom: 8 }}>{t("Financial Summary")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 13 }}>
            <span style={{ color: theme.gray }}>{t("Original amount:")}</span>
            <span style={{ textAlign: "end", color: theme.navy }}>{t("{amount} EGP", { amount: sumBeforeDiscount.toFixed(2) })}</span>
            {discountPct > 0 && (
              <>
                <span style={{ color: theme.gray }}>{t("Discount ({pct}%):", { pct: discountPct })}</span>
                <span style={{ textAlign: "end", color: "#b45309" }}><Ltr>-{discountAmount.toFixed(2)}</Ltr> {t("EGP")}</span>
              </>
            )}
            <span style={{ color: theme.gray, fontWeight: 700 }}>{t("Amount due:")}</span>
            <span style={{ textAlign: "end", color: theme.navy, fontWeight: 700 }}>{t("{amount} EGP", { amount: finalAmountDue.toFixed(2) })}</span>
            <span style={{ color: theme.gray }}>{t("Already paid:")}</span>
            <span style={{ textAlign: "end", color: theme.navy }}>{t("{amount} EGP", { amount: alreadyPaid.toFixed(2) })}</span>
            {projectedNewPayment > 0 && (
              <>
                <span style={{ color: theme.gray }}>{t("This payment:")}</span>
                <span style={{ textAlign: "end", color: "#2e7d32" }}><Ltr>+{projectedNewPayment.toFixed(2)}</Ltr> {t("EGP")}</span>
              </>
            )}
            <span style={{ color: theme.gray, fontWeight: 700 }}>{t("Remaining for settlement:")}</span>
            <span style={{ textAlign: "end", fontWeight: 700, color: remainingForSettlement > 0.01 ? "#ba1a1a" : "#2e7d32" }}>
              <Ltr>{remainingForSettlement.toFixed(2)}</Ltr> {t("EGP")}
            </span>
          </div>

          <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
            <div style={{ flex: 1 }}>
              {existingPayments.length > 0 && (
                <div style={{ background: "#f6f6f9", borderRadius: 8, padding: "10px 12px", marginBottom: 12 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: theme.navy, marginBottom: 6 }}>
                    {t("Already recorded — do not enter these again")}
                  </div>
                  {existingPayments.map((p) => (
                    <div key={p.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12, color: theme.navy, padding: "3px 0" }}>
                      <span>
                        {t("{amount} EGP", { amount: Number(p.amount).toLocaleString() })} &middot; {t(p.payment_method)}
                      </span>
                      <span style={{ color: theme.gray }}>
                        {new Date(p.paid_at).toLocaleDateString(dateLocale(), { day: "numeric", month: "short" })}
                        {p.created_by_name ? ` \u00b7 ${p.created_by_name}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <FieldLabel>{t("Record a New Payment (optional)")}</FieldLabel>
              <input
                type="number"
                style={inp}
                value={form.new_payment_amount}
                onChange={(e) => setForm({ ...form, new_payment_amount: e.target.value })}
                placeholder="0.00"
              />
            </div>
            <div style={{ flex: 1 }}>
              <FieldLabel>&nbsp;</FieldLabel>
              <select style={inp} value={form.new_payment_method} onChange={(e) => setForm({ ...form, new_payment_method: e.target.value })}>
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>{t(m)}</option>
                ))}
              </select>
            </div>
          </div>
          <p style={{ fontSize: 11, color: theme.gray, margin: "4px 0 0" }}>
            {t("E.g. the patient just paid off the rest of a partial balance. Logged with today's date, not the visit's date, so it counts correctly in today's cash-in-hand.")}
            {!isAdmin && ` ${t("Like the rest of this form, it won't take effect until an admin approves it.")}`}
          </p>
        </div>

        <FieldLabel>{t("Notes")}</FieldLabel>
        <input style={inp} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />

        {/* Shown when today's list price no longer matches what the patient was
            actually charged - usually because a price has since changed. The
            stored figure is kept unless someone deliberately chooses otherwise,
            or has changed the scan types, which is the one edit that genuinely
            changes the price. */}
        {!scanTypesChanged && Math.abs(sumAfterDiscount - storedAmountDue) > 0.01 && (
          <div style={{ fontSize: 12, background: "#fff8e1", border: "1px solid #f0d58c", color: "#8a6d00", padding: "10px 12px", borderRadius: 8, margin: "12px 0 4px" }}>
            {fillNodes(t("This visit was charged {charged}. At today's prices the same scans come to {today}. The charged amount is kept unless you say otherwise."), {
              charged: <strong>{t("{amount} EGP", { amount: storedAmountDue.toFixed(2) })}</strong>,
              today: <strong>{t("{amount} EGP", { amount: sumAfterDiscount.toFixed(2) })}</strong>,
            })}
            <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
              <input type="checkbox" checked={recalcAmount} onChange={(e) => setRecalcAmount(e.target.checked)} />
              {t("Re-price this visit at today's prices")}
            </label>
          </div>
        )}
        {amountDiffers && (
          <p style={{ fontSize: 12, background: "#fdecea", color: "#8c1d18", padding: "10px 12px", borderRadius: 8, margin: "12px 0 4px" }}>
            {t("Saving now changes the amount due from {from} EGP to {to} EGP.", { from: storedAmountDue.toFixed(2), to: finalAmountDue.toFixed(2) })}
          </p>
        )}
        {error && <p style={{ color: "#ba1a1a", fontSize: 13 }}>{t(error)}</p>}
        <button type="submit" disabled={saving} style={{ ...actionBtn, marginTop: 6 }}>
          {saving ? t("Saving...") : isAdmin ? t("Save Changes") : t("Submit for Approval")}
        </button>
      </form>
    </Modal>
  );
}

// Puts React nodes (bold amounts etc.) into a translated sentence at its
// {placeholders}, so the word order follows the language rather than the code.
function fillNodes(text, nodes) {
  return String(text)
    .split(/(\{\w+\})/)
    .map((part, i) => {
      const m = part.match(/^\{(\w+)\}$/);
      return m && nodes[m[1]] !== undefined ? <Fragment key={i}>{nodes[m[1]]}</Fragment> : part;
    });
}

function Modal({ title, children, onClose, wide }) {
  const { t } = useT();
  // Header stays fixed at the top of the modal while only the body below it
  // scrolls - a flex column with the header as a non-shrinking child and the
  // body as the one scrollable region, rather than the whole card (header
  // included) scrolling as one block.
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(18,11,56,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60, padding: 20 }}>
      <div style={{ background: "#fff", borderRadius: 16, width: wide ? 480 : 380, maxHeight: "88vh", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "26px 26px 14px", flexShrink: 0, borderBottom: "1px solid #f0f0f0" }}>
          <h3 style={{ margin: 0, color: theme.navy, fontSize: 17 }}>{title}</h3>
          <button onClick={onClose} aria-label={t("Close")} style={{ border: "none", background: "none", fontSize: 18, cursor: "pointer", color: theme.gray }}>×</button>
        </div>
        <div style={{ padding: "14px 26px 26px", overflowY: "auto", minHeight: 0 }}>
          {children}
        </div>
      </div>
    </div>
  );
}
function FieldLabel({ children }) {
  return <label style={{ fontSize: 11, fontWeight: 600, color: theme.navy, display: "block", marginBottom: 4, marginTop: 8 }}>{children}</label>;
}
function TotalRow({ label, value, bold, negative }) {
  const { t } = useT();
  return (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0", fontSize: bold ? 14 : 12 }}>
      <span style={{ color: bold ? theme.navy : theme.gray, fontWeight: bold ? 700 : 500 }}>{label}</span>
      <span style={{ color: negative ? "#ba1a1a" : theme.navy, fontWeight: bold ? 700 : 600 }}>{t("{amount} EGP", { amount: formatMoney(value, { decimals: 2 }) })}</span>
    </div>
  );
}

// The five stage flags used to be pill chips whose date/owner was only visible
// on hover, which meant the audit trail was effectively invisible on a touch
// screen. Same data, same toggles, laid out as a table so Status / when / who
// are all readable at a glance.
// Minutes as something a person reads: "1h 30m", not "90".
function readableMinutes(mins) {
  const m = Math.max(Math.round(Number(mins) || 0), 0);
  if (m < 60) return tx("{m}m", { m });
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? tx("{h}h {m}m", { h, m: rest }) : tx("{h}h", { h });
}

function minutesSince(ts) {
  if (!ts) return null;
  return (Date.now() - new Date(ts).getTime()) / 60000;
}

// Late means: still not done and already past its target. A finished step is
// never late - it is simply however long it took.
function stepLate(r) {
  if (!r.target || r.active) return false;
  const waited = minutesSince(r.startedAt) ?? null;
  return waited !== null && waited > r.target;
}

function stepTargetLabel(r) {
  const target = readableMinutes(r.target);
  if (r.active) return tx("target {target}", { target });
  const waited = minutesSince(r.startedAt);
  if (waited === null) return tx("target {target}", { target });
  return waited > r.target
    ? tx("{over} over {target}", { over: readableMinutes(waited - r.target), target })
    : tx("target {target}", { target });
}

function StageTable({ rows }) {
  const { t } = useT();
  const cell = { padding: "6px 10px", fontSize: 11, textAlign: "start", verticalAlign: "middle" };
  const head = { ...cell, fontSize: 10, fontWeight: 700, color: "#8A8694", textTransform: "uppercase", letterSpacing: 0.4 };
  return (
    <div style={{ overflowX: "auto", marginTop: 4 }}>
      <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 380 }}>
        <thead>
          <tr style={{ borderBottom: "1px solid #ececf0" }}>
            <th style={head}>{t("Status")}</th>
            <th style={head}>{t("Date & Time")}</th>
            <th style={head}>{t("By")}</th>
            <th style={head}>{t("Target")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} style={{ borderBottom: "1px solid #f5f5f7" }}>
              <td style={cell}>
                <button
                  type="button"
                  onClick={r.onClick}
                  disabled={!r.onClick}
                  title={r.onClick ? (r.warn ? t("Click to review") : t("Click to toggle")) : undefined}
                  style={{
                    fontSize: 11,
                    padding: "4px 10px",
                    borderRadius: 999,
                    fontWeight: 700,
                    border: "none",
                    // A row can be active AND still need attention (an
                    // unmatched study did reach the gateway, it just wasn't
                    // filed automatically) - warn overrides the usual green
                    // so that case never reads as quietly done.
                    background: r.warn ? "#fdecea" : r.active ? "#e8f5e9" : "#f5f5f5",
                    color: r.warn ? "#b42318" : r.active ? "#2e7d32" : "#aaa",
                    cursor: r.onClick ? "pointer" : "default",
                    whiteSpace: "nowrap",
                  }}
                >
                  {r.warn ? "\u26a0" : r.active ? "\u2713" : "\u25cb"} {t(r.label)}
                </button>
              </td>
              <td style={{ ...cell, color: r.active && r.timestamp ? "#27214D" : "#bbb", whiteSpace: "nowrap" }}>
                {r.active && r.timestamp
                  ? new Date(r.timestamp).toLocaleString(dateLocale(), {
                      day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
                    })
                  : "\u2014"}
              </td>
              <td style={{ ...cell, color: r.active && r.byName ? "#27214D" : "#bbb" }}>
                {r.active && r.byName ? r.byName : "\u2014"}
              </td>
              {/* The target is only worth showing against something real: how
                  long the step actually took once it is done, and how long it
                  has been waiting while it is not. A step with no target set
                  says nothing rather than pretending to a standard. */}
              <td style={{ ...cell, whiteSpace: "nowrap", color: stepLate(r) ? "#b42318" : "#8A8694", fontWeight: stepLate(r) ? 700 : 400 }}>
                {r.target ? stepTargetLabel(r) : "\u2014"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Builds the CBCT gateway's own 4-step row set for one visit, matching the
// same shape StageTable already expects everywhere else. `log` is
// gatewayLog[visit.id] - {worklist_created, study_received, study_matched,
// study_unmatched}, each an ISO timestamp or undefined if that checkpoint
// hasn't happened (or predates the study_received logging added later, in
// which case it's simply left blank rather than guessed).
function gatewayRows(v, log) {
  const status = v.dicom_worklist_status; // 'pending' | 'worklist_created' | 'matched' | 'unmatched'
  const received = log?.study_received;
  const outcomeAt = status === "matched" ? log?.study_matched : status === "unmatched" ? log?.study_unmatched : null;
  return [
    {
      label: "Worklist Pushed",
      active: Boolean(status && status !== "pending"),
      timestamp: log?.worklist_created,
    },
    {
      label: "Study Received",
      active: Boolean(received || status === "matched" || status === "unmatched"),
      timestamp: received,
    },
    status === "unmatched"
      ? {
          label: "Unmatched – Needs Review",
          active: true,
          warn: true,
          timestamp: outcomeAt,
          onClick: () => window.open("/dashboard/settings/unmatched-scans", "_blank"),
        }
      : {
          label: "Matched & Filed",
          active: status === "matched",
          timestamp: outcomeAt,
        },
  ];
}

function StageChip({ label, active, onClick, timestamp, byName }) {
  const { t } = useT();
  const when = timestamp ? new Date(timestamp).toLocaleString(dateLocale(), { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  const tooltip = active && timestamp
    ? byName
      ? t("{label} on {date} by {name}", { label: t(label), date: when, name: byName })
      : t("{label} on {date}", { label: t(label), date: when })
    : onClick
    ? t("Click to toggle")
    : undefined;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      title={tooltip}
      style={{
        fontSize: 11,
        padding: "4px 10px",
        borderRadius: 999,
        fontWeight: 700,
        border: "none",
        background: active ? "#e8f5e9" : "#f5f5f5",
        color: active ? "#2e7d32" : "#aaa",
        cursor: onClick ? "pointer" : "default",
      }}
    >
      {active ? "✓" : "○"} {t(label)}
    </button>
  );
}

const actionBtn = {
  display: "block",
  width: "100%",
  padding: "12px 0",
  marginBottom: 10,
  borderRadius: 8,
  border: "none",
  background: theme.navy,
  color: "#fff",
  fontWeight: 600,
  cursor: "pointer",
  fontSize: 13,
};
const filterLabel = { fontSize: 10, color: "#48464E", fontWeight: 600, marginBottom: 3 };
const filterInp = { padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", fontSize: 12, fontFamily: "inherit", color: "#27214D" };
const smallBtn = {
  padding: "6px 12px",
  borderRadius: 6,
  border: "1px solid #ddd",
  background: "#fff",
  color: theme.navy,
  fontSize: 12,
  cursor: "pointer",
};
const inp = { width: "100%", padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", fontSize: 13, boxSizing: "border-box", marginBottom: 10, fontFamily: "inherit" };
const editLabel = { display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 };
const editInp = { width: "100%", padding: "9px 10px", borderRadius: 6, border: "1px solid #ddd", fontSize: 13, boxSizing: "border-box" };

const fileActionBtn = {
  flex: 1,
  padding: "5px 8px",
  borderRadius: 6,
  border: "1px solid #ddd",
  background: "#fff",
  color: "#27214D",
  fontSize: 11,
  fontWeight: 700,
  cursor: "pointer",
};

// Correcting a payment method, for admins only. The database refuses this for
// anyone else and insists on a reason, so the form asks for both rather than
// letting the save fail after the fact.
function CorrectPaymentMethod({ payments, profile, onClose, onSaved }) {
  const { t } = useT();
  const [paymentId, setPaymentId] = useState(payments[0]?.id || "");
  const [method, setMethod] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const current = payments.find((p) => p.id === paymentId);

  async function save() {
    setError("");
    if (!method) return setError("Choose what the method should be.");
    if (reason.trim().length < 5) return setError("Give a short reason - it stays on the record.");
    setSaving(true);
    const { error: err } = await supabase.rpc("correct_payment_method", {
      p_payment_id: paymentId,
      p_new_method: method,
      p_reason: reason.trim(),
      p_staff_id: profile?.id || null,
      p_staff_name: profile?.name || null,
    });
    setSaving(false);
    if (err) return setError(err.message);
    onSaved();
  }

  const box = { padding: "7px 8px", borderRadius: 6, border: "1px solid #ddd", fontSize: 13, width: "100%" };

  return (
    <div style={{ marginTop: 8, padding: 12, borderRadius: 8, background: "#fbf7ec", border: "1px solid #e6d08a" }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: "#8a6d00", marginBottom: 8 }}>
        {t("Correct the payment method. The original stays on the record with your name and reason.")}
      </div>

      {payments.length > 1 && (
        <select value={paymentId} onChange={(e) => setPaymentId(e.target.value)} style={{ ...box, marginBottom: 6 }}>
          {payments.map((p) => (
            <option key={p.id} value={p.id}>
              {t("{amount} EGP", { amount: Number(p.amount).toFixed(2) })} · {t(p.payment_method)}
            </option>
          ))}
        </select>
      )}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-start" }}>
        <select value={method} onChange={(e) => setMethod(e.target.value)} style={{ ...box, width: 130 }}>
          <option value="">{t("Change to...")}</option>
          {["Cash", "Visa", "InstaPay", "Wallet"]
            .filter((m) => m !== current?.payment_method)
            .map((m) => <option key={m} value={m}>{t(m)}</option>)}
        </select>
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t("Why is it being corrected?")}
          style={{ ...box, flex: 1, minWidth: 200 }}
        />
      </div>

      {method === "Cash" && (
        <p style={{ fontSize: 11, color: "#8a6d00", margin: "6px 0 0" }}>
          {t("This puts the money into the hands of whoever logged the payment, and it will show in their cash.")}
        </p>
      )}
      {current?.payment_method === "Cash" && method && method !== "Cash" && (
        <p style={{ fontSize: 11, color: "#8a6d00", margin: "6px 0 0" }}>
          {t("This takes the money out of the hands of whoever logged it, and their cash total drops by {amount} EGP.", { amount: Number(current.amount).toFixed(2) })}
        </p>
      )}

      {error && <p style={{ fontSize: 12, color: "#b42318", margin: "6px 0 0" }}>{t(error)}</p>}

      <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
        <button onClick={save} disabled={saving} style={{ padding: "7px 14px", borderRadius: 6, border: "none", background: theme.gold, color: theme.navy, fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
          {saving ? t("Saving...") : t("Correct it")}
        </button>
        <button onClick={onClose} style={{ padding: "7px 14px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", fontSize: 13, cursor: "pointer" }}>
          {t("Cancel")}
        </button>
      </div>
    </div>
  );
}

// Shows what backs a payment: a real Paymob charge, an assumption, or nothing
// yet. Card payments taken minutes ago legitimately sit unproven for a short
// while, because Paymob publishes the charge a little after the tap.
function PaymentProof({ payment, onRecheck, recheckState }) {
  const { t } = useT();
  const v = payment?.payment_verification;
  // InstaPay has no gateway: an admin confirms it in the Action Center (0126).
  if (payment?.payment_method === "InstaPay") {
    return <VerifyPill method="instapay" verification={v} verifiedBy={payment.verified_by_name} />;
  }
  if (!v && !["Visa", "Wallet"].includes(payment?.payment_method)) return null;

  const pill = {
    display: "inline-block",
    marginInlineStart: 6,
    padding: "1px 6px",
    borderRadius: 999,
    fontSize: 10,
    fontWeight: 700,
    verticalAlign: "middle",
  };

  if (["verified_paymob", "verified_paymob_historical", "verified_paymob_group", "verified_paymob_late"].includes(v)) {
    const card = [payment.paymob_card_brand, payment.paymob_card_last4 ? `····${payment.paymob_card_last4}` : null]
      .filter(Boolean)
      .join(" ");
    return (
      <span
        style={{ ...pill, background: "#f6faf7", border: "1px solid #dbe7de", color: "#1e7a3c" }}
        title={`${t("Paymob transaction {id}", { id: payment.paymob_transaction_id })}${payment.paymob_fees != null ? ` · ${t("fee {amount} EGP", { amount: Number(payment.paymob_fees).toFixed(2) })}` : ""}`}
      >
        ✓ {t("Verified")}{card ? <> · <Ltr>{card}</Ltr></> : ""}
        {v === "verified_paymob_group" ? ` · ${t("shared swipe")}` : ""}
      </span>
    );
  }

  if (v === "approved_by_admin") {
    // Deliberately not green. An admin vouching for a payment is a weaker
    // claim than the gateway confirming it, and the two should never look the
    // same at a glance.
    return (
      <span style={{ ...pill, background: "#f4f6fb", border: "1px solid #ccd6ea", color: "#31518f" }}
        title={t("No Paymob charge was found. An admin confirmed the money arrived.")}>
        {t("Approved by admin")}
      </span>
    );
  }

  if (v === "assumed_pre_launch") {
    return (
      <span style={{ ...pill, background: "#f6f7f8", border: "1px solid #e3e6e9", color: "#5a6570" }}
        title={t("Taken before the platform went live. No card charge matched it, so it is recorded as cash collected.")}>
        {t("Cash (before launch)")}
      </span>
    );
  }

  // Only offered on a card payment with no proof yet. On a cash payment or one
  // already confirmed there is nothing to look for, and a button that usually
  // does nothing stops being read.
  const looksLikeCard = ["Visa", "InstaPay", "Wallet"].includes(payment.payment_method);

  return (
    <>
      <span style={{ ...pill, background: "#fffaf0", border: "1px solid #eddcb4", color: "#8a6d00" }}
        title={t("No matching card charge found in Paymob yet.")}>
        {t("Awaiting card proof")}
      </span>
      {looksLikeCard && onRecheck && (
        <button
          onClick={onRecheck}
          disabled={recheckState?.busy}
          style={{
            marginInlineStart: 6, background: "none", border: "none", padding: 0,
            cursor: recheckState?.busy ? "default" : "pointer",
            color: "#8a6d00", fontSize: 10, fontWeight: 700, textDecoration: "underline",
            verticalAlign: "middle",
          }}
        >
          {recheckState?.busy ? t("Checking Paymob...") : t("Check now")}
        </button>
      )}
      {recheckState?.message && (
        <span style={{ marginInlineStart: 6, fontSize: 10, color: "#b42318" }}>{t(recheckState.message)}</span>
      )}
    </>
  );
}
