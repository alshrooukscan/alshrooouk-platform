"use client";
import { Fragment, useEffect, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { theme } from "../../../lib/theme";
import ImpersonationBanner from "../../../components/ImpersonationBanner";
import { formatMoney } from "../../../lib/format";
import Loading from "../../../lib/Loading";
import PerfectAttendanceCard from "../../../components/PerfectAttendanceCard";
import { loadFaceModels, extractDescriptor } from "../../../lib/faceMatch";
import { useT, tx, txCode, currentLocale, Ltr } from "../../../lib/i18n";
import LanguageToggle from "../../../lib/i18n/LanguageToggle";

// Dates written with Arabic month/day names but Western digits when the
// person reads the portal in Arabic; English keeps the exact format it had.
function dateLocale(fallback) {
  return currentLocale() === "ar" ? "ar-EG-u-nu-latn" : fallback;
}

// One translated sentence with a few parts in bold: the sentence stays one
// dictionary entry, and {name}-style slots are filled with JSX.
function richText(str, parts) {
  return String(str).split(/(\{\w+\})/).map((seg, i) => {
    const m = seg.match(/^\{(\w+)\}$/);
    return m && parts[m[1]] !== undefined ? <Fragment key={i}>{parts[m[1]]}</Fragment> : seg;
  });
}

// Same wording the dashboard uses, so a figure means the same thing wherever
// an employee reads it.
const BRAND_LABEL = {
  scan: "Scan",
  dental_stock: "Dental Supply",
  el3awama_stock: "El3awama F&B",
};
const MOVEMENT_LABEL = {
  cash_out: "Cash spent",
  cash_transfer: "Cash handed over",
  cash_collection: "Cash collected",
  cash_conversion: "Converted to digital",
};

export default function EmployeePortalPage() {
  const { t, tCode, isAr } = useT();
  const [data, setData] = useState(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const [loading, setLoading] = useState(true);
  const [punching, setPunching] = useState(false);
  const [geoError, setGeoError] = useState("");
  const [tab, setTab] = useState("overview");

  // Hidden on arrival, every time. Nothing is remembered between visits: the
  // point is that opening the app never puts a salary on screen.
  const [revealed, setRevealed] = useState(false);
  const [askPassword, setAskPassword] = useState(false);
  const [pwDraft, setPwDraft] = useState("");
  const [pwError, setPwError] = useState("");
  const [pwBusy, setPwBusy] = useState(false);

  // Leaving the screen hides it again. Switching tabs counts as leaving, and so
  // does putting the phone down - a page left open on a desk should not still
  // be showing somebody's pay when it is picked up.
  useEffect(() => { setRevealed(false); setAskPassword(false); setPwDraft(""); }, [tab]);
  useEffect(() => {
    function onHide() { if (document.hidden) { setRevealed(false); setAskPassword(false); setPwDraft(""); } }
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, []);

  // Defined once and rendered on every tab that shows money, so the control
  // cannot exist on one screen and be missing on another.
  const payGate = (
    <>
            {/* One control for the whole screen rather than one per figure:
        the decision is "show me my pay", not "show me this number". */}
    {/* data? , not data. - this is built at the top of the component, before
        the fetch has returned, so on the very first render data is still null.
        Dereferencing it there threw and took the whole portal down for every
        employee. The guard below reads the same either way once loaded. */}
    {!data?.impersonatedBy && (
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
        <button
          onClick={() => (revealed ? setRevealed(false) : setAskPassword(true))}
          style={{
            display: "flex", alignItems: "center", gap: 8,
            background: "#fff", border: "1px solid #e2e0e8", borderRadius: 999,
            padding: "8px 14px", cursor: "pointer", color: theme.navy,
            fontWeight: 700, fontSize: 13,
          }}
        >
          <span style={{ fontSize: 15, lineHeight: 1 }}>{revealed ? "\u{1F648}" : "\u{1F441}"}</span>
          {revealed ? t("Hide my pay") : t("Show my pay")}
        </button>
        {!revealed && (
          <span style={{ fontSize: 11, color: theme.gray }}>
            {t("Hidden until you enter your password.")}
          </span>
        )}
      </div>
    )}

    {askPassword && (
      <div style={{ background: "#fff", border: "1px solid #e2e0e8", borderRadius: 14, padding: 16, marginBottom: 14 }}>
        <div style={{ fontSize: 13, color: theme.navy, fontWeight: 700, marginBottom: 2 }}>
          {t("Enter your password")}
        </div>
        <div style={{ fontSize: 11, color: theme.gray, marginBottom: 10 }}>
          {t("The same one you use to sign in. This confirms it is you before your pay is shown.")}
        </div>
        <input
          type="password"
          value={pwDraft}
          autoFocus
          onChange={(e) => setPwDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && pwDraft && !pwBusy) submitPassword(); }}
          style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid #ddd", fontSize: 14, boxSizing: "border-box" }}
        />
        {pwError && <div style={{ color: "#ba1a1a", fontSize: 12, marginTop: 8 }}>{t(pwError)}</div>}
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button
            onClick={submitPassword}
            disabled={pwBusy || !pwDraft}
            style={{ padding: "9px 18px", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, fontSize: 13, cursor: pwBusy ? "default" : "pointer" }}
          >
            {pwBusy ? t("Checking...") : t("Show")}
          </button>
          <button
            onClick={() => { setAskPassword(false); setPwDraft(""); setPwError(""); }}
            style={{ padding: "9px 18px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, fontWeight: 700, fontSize: 13, cursor: "pointer" }}
          >
            {t("Cancel")}
          </button>
        </div>
      </div>
    )}
    </>
  );

  async function submitPassword() {
    setPwBusy(true); setPwError("");
    try {
      const res = await fetch("/api/portal/employee/reveal-pay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pwDraft }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setPwError(j.error || tx("That did not work.")); setPwBusy(false); return; }
      setRevealed(true); setAskPassword(false); setPwDraft("");
    } catch (e) { setPwError(e.message); }
    setPwBusy(false);
  }
  const router = useRouter();

  useEffect(() => {
    load();
  }, []);

  async function load() {
    const r = await fetch("/api/portal/employee/data");
    if (!r.ok) {
      router.replace("/login");
      return;
    }
    const d = await r.json();
    if (d.mustChangePassword) {
      router.replace("/portal/change-password");
      return;
    }
    setData(d);
    setLoading(false);
  }

  async function handleLogout() {
    await fetch("/api/portal/logout", { method: "POST" });
    router.push("/login");
  }

  async function handleOpenDashboard() {
    const res = await fetch("/api/portal/employee/dashboard-link", { method: "POST" });
    const result = await res.json();
    if (result.link) {
      window.open(result.link, "_blank");
    } else {
      alert(tx(result.error || "Could not open dashboard"));
    }
  }

  const [captureEventType, setCaptureEventType] = useState(null);

  function handlePunch(eventType) {
    setGeoError("");
    setCaptureEventType(eventType);
  }

  // FaceLocationCapture now owns the whole submit/retry/warn/confirm cycle
  // itself (it needs the camera and location refs throughout that loop
  // anyway) and calls this once a final outcome exists - either a
  // successfully recorded event, or an error worth surfacing.
  function handleClockDone(result) {
    if (result?.error) {
      setGeoError(result.error);
    }
    setPunching(false);
    setCaptureEventType(null);
    load();
  }

  if (loading) return <Loading />;

  // Ticks once a minute while a shift is open. The only moving thing on the
  // page, and it moves because the shift really is getting longer.
  const lastEvent = data.events[0];
  const elapsed = (() => {
    if (lastEvent?.event_type !== "login") return "--:--";
    const mins = Math.max(0, Math.floor((nowTick - new Date(lastEvent.event_time).getTime()) / 60000));
    return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
  })();
  const nextAction = lastEvent?.event_type === "login" ? "logout" : "login";
  const onShift = lastEvent?.event_type === "login";
  const shiftStartLabel = lastEvent
    ? new Date(lastEvent.event_time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "";
  // Money is hidden until the person shows it is them. Being signed in is not
  // the same as choosing to show your salary to whoever is standing behind you
  // or picks up the phone you left on the desk.
  //
  // money() is used for every figure that is money. Hours and days are not
  // money and stay visible - hiding them would say nothing about pay and only
  // make the page harder to read.
  // An admin looking through Login as sees the figures without a password, as
  // agreed - their own session authorises it, and ImpersonationBanner above
  // makes plain on screen that this is not the employee looking.
  const payShown = revealed || !!data.impersonatedBy;

  const money = (v, opts) =>
    payShown ? formatMoney(v, opts) : "\u2022\u2022\u2022\u2022\u2022";

  const annualBase = payShown ? formatMoney(Number(data.employee?.fixed_salary || 0) * 12) : "\u2022\u2022\u2022\u2022\u2022";

  return (
    <div style={{ minHeight: "100vh", background: theme.bg }}>
      <ImpersonationBanner impersonatedBy={data.impersonatedBy} name={data.employee?.name} />
      <div style={{ background: theme.navy, padding: "10px 20px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <img src="/logo-mark.png" alt="" style={{ height: 32, width: "auto" }} />
          <span style={{ color: "#fff", fontWeight: 700, fontSize: 14 }}>Al Shrooouk Scan &amp; Lab</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <LanguageToggle compact style={{ color: "#fff", borderColor: "rgba(255,255,255,0.3)" }} />
          <button onClick={handleLogout} style={{ background: "transparent", border: "1px solid rgba(255,255,255,0.3)", color: "#fff", borderRadius: 6, padding: "6px 12px", fontSize: 12, cursor: "pointer" }}>
            {t("Log Out")}
          </button>
        </div>
      </div>

      {/* Keyed on payShown so showing or hiding pay redraws this part from
          scratch. A browser translating the page (Chrome "Translate") swaps the
          text for its own copy, and React's in-place updates then land on text
          that is no longer on screen: after the password only Gross appeared and
          every other figure stayed as dots (Mohamed Said, 6 Dec 2026). */}
      <div key={payShown ? "pay-shown" : "pay-hidden"} style={{ maxWidth: 480, margin: "0 auto", padding: "24px 16px" }}>
        <h2 style={{ color: theme.navy, margin: "0 0 2px", fontSize: 26, letterSpacing: "-0.02em" }}>{data.employee?.name}</h2>
        <p style={{ color: theme.gray, margin: "0 0 18px", fontSize: 13 }}>
          {data.employee?.role}
          <span style={{ color: "#c9c7d0" }}> · </span>
          {data.employee?.hr_id}
        </p>

        {/* Tabs size to their own words and wrap onto a second line on a
            phone. A sideways-scrolling row hid the last tabs (Vacations,
            Excuses) off-screen, so staff could not find where to ask for
            leave. Labels follow the language toggle in the header. */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
            marginBottom: 20,
          }}
        >
          {[
            { key: "overview", label: "Overview" },
            { key: "schedule", label: "Schedule" },
            { key: "swaps", label: "Swaps" },
            { key: "attendance", label: "Fix Attendance" },
            { key: "payslips", label: "Payslips" },
            { key: "vacations", label: "Vacations" },
            { key: "excuses", label: "Excuses" },
            { key: "transfers", label: "Cash Transfers" },
          ].map((tb) => (
            <button
              key={tb.key}
              onClick={() => setTab(tb.key)}
              style={{
                flexShrink: 0,
                padding: "9px 14px",
                borderRadius: 999,
                border: `1px solid ${tab === tb.key ? theme.navy : "#e2e0e8"}`,
                background: tab === tb.key ? theme.navy : "#fff",
                color: tab === tb.key ? "#fff" : theme.navy,
                fontWeight: 600,
                fontSize: 13,
                whiteSpace: "nowrap",
                cursor: "pointer",
              }}
            >
              {t(tb.label)}
            </button>
          ))}
        </div>

        {tab === "overview" && (
          <>
            {/* The page's one loud element. Whether someone is on shift is the
                reason they opened this at all, so the band answers it by its own
                colour before a word is read, and counts the time up. It replaced
                a grey line reading "Last: login at 11:11:40 AM", which made the
                reader do the work of turning a timestamp into an answer.
                "Sign Out" also sat inches under the header's "Log Out" meaning
                something entirely different - one ends your shift, the other
                closes your account. They are named for what they do now. */}
            <div
              style={{
                background: onShift ? theme.navy : "#fff",
                border: onShift ? "none" : "1px solid #e2e0e8",
                borderRadius: 18,
                padding: "22px 20px",
                marginBottom: 16,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 999,
                    background: onShift ? "#6ee7a0" : "#c9c7d0",
                    flexShrink: 0,
                  }}
                />
                <span style={{ color: onShift ? "rgba(255,255,255,0.75)" : theme.gray, fontSize: 13 }}>
                  {onShift ? t("On shift") : t("Not on shift")}
                </span>
              </div>

              <div style={{ color: onShift ? "#fff" : theme.navy, fontSize: 34, fontWeight: 700, letterSpacing: "-0.03em", lineHeight: 1.1 }}>
                {onShift ? elapsed : "--:--"}
              </div>
              <div style={{ color: onShift ? "rgba(255,255,255,0.6)" : theme.gray, fontSize: 12, marginTop: 4 }}>
                {onShift
                  ? t("Started at {time}", { time: shiftStartLabel })
                  : lastEvent
                  ? t("Last shift ended at {time}", { time: shiftStartLabel })
                  : t("You haven't started a shift today.")}
              </div>

              <button
                onClick={() => handlePunch(nextAction)}
                disabled={punching}
                style={{
                  width: "100%",
                  marginTop: 18,
                  padding: "14px 0",
                  borderRadius: 12,
                  border: "none",
                  background: onShift ? `linear-gradient(135deg, ${theme.gold}, ${theme.goldLight})` : theme.navy,
                  color: onShift ? theme.navy : "#fff",
                  fontWeight: 700,
                  fontSize: 15,
                  cursor: punching ? "wait" : "pointer",
                }}
              >
                {punching ? t("Checking your location...") : onShift ? t("End shift") : t("Start shift")}
              </button>

              {geoError && (
                <p style={{ color: onShift ? "#ffb4ab" : "#ba1a1a", fontSize: 12, marginTop: 10, marginBottom: 0 }}>{t(geoError)}</p>
              )}
              <p style={{ fontSize: 11, color: onShift ? "rgba(255,255,255,0.5)" : "#8e8c96", marginTop: 12, marginBottom: 0, lineHeight: 1.5 }}>
                {t("Only works from the clinic. Your location and IP are recorded with each entry.")}
              </p>
            </div>

            {/* Made deliberately quiet in the last pass, which went too far: for
                staff who have it, this is a door they use every shift and it
                stopped looking pressable. It is a filled button again - gold, so
                it reads as an action against the navy shift band above without
                competing with it for the top of the page. */}
            {data.employee?.staff_account_email && Object.values(data.employee?.permissions || {}).some(Boolean) && (
              <button
                onClick={handleOpenDashboard}
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 10,
                  background: `linear-gradient(135deg, ${theme.gold}, ${theme.goldLight})`,
                  border: "none",
                  borderRadius: 14,
                  padding: "16px 18px",
                  marginBottom: 20,
                  cursor: "pointer",
                  boxShadow: "0 6px 18px rgba(169,139,77,0.28)",
                }}
              >
                <span style={{ color: theme.navy, fontWeight: 700, fontSize: 15 }}>{t("Open staff dashboard")}</span>
                <span style={{ color: theme.navy, fontSize: 18, lineHeight: 1 }}>{isAr ? "\u2039" : "\u203a"}</span>
              </button>
            )}

            {payGate}

            <PerfectAttendanceCard
              pa={data.attendanceGoal}
              approved={!!data.currentSlip?.bonuses?.some((b) => String(b.name).toLowerCase().startsWith("perfect attendance"))}
              hideMoney={!payShown}
            />

            {/* Earned so far leads, because it is the question a person opens
                this page to answer: what have I made this month. The salary
                below is the arrangement; this is the money. It matters most for
                the five staff paid by the hour, whose salary fields are zero
                and who therefore saw nothing here at all. */}
            {data.accrued && (
              <div style={{ background: "#fff", border: "1px solid #eceaf1", borderRadius: 14, padding: 18, marginBottom: 14 }}>
                <div style={{ color: theme.gray, fontSize: 13, marginBottom: 6 }}>
                  {t("Earned so far")} &middot; {data.accruedPeriod}
                </div>
                <div style={{ color: theme.navy, fontSize: 28, fontWeight: 700, letterSpacing: "-0.02em" }}>
                  {money(data.accrued.indicative_net, { decimals: 2 })}{" "}
                  <span style={{ fontSize: 15, fontWeight: 600, color: theme.gray }}>{t("EGP")}</span>
                </div>

                <div style={{ display: "flex", gap: 20, marginTop: 14, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ color: theme.gray, fontSize: 11 }}>{t("Hours worked")}</div>
                    <div style={{ color: theme.navy, fontSize: 14, fontWeight: 600 }}>
                      {formatMoney(data.accrued.paid_hours, { decimals: 2 })}
                    </div>
                  </div>
                  <div>
                    <div style={{ color: theme.gray, fontSize: 11 }}>{t("Days paid")}</div>
                    <div style={{ color: theme.navy, fontSize: 14, fontWeight: 600 }}>{data.accrued.paid_days}</div>
                  </div>
                  <div>
                    <div style={{ color: theme.gray, fontSize: 11 }}>{t("Gross")}</div>
                    <div style={{ color: theme.navy, fontSize: 14, fontWeight: 600 }}>
                      {money(data.accrued.gross, { decimals: 2 })}
                    </div>
                    {Number(data.accrued.expected_gross) > Number(data.accrued.gross) && (
                      <div style={{ color: theme.gray, fontSize: 10 }}>
                        {t("of {amount} for the full month", { amount: money(data.accrued.expected_gross, { decimals: 0 }) })}
                      </div>
                    )}
                  </div>
                  {Number(data.accrued.report_bonus) > 0 && (
                    <div>
                      <div style={{ color: theme.gray, fontSize: 11 }}>{t("Report bonus")}</div>
                      <div style={{ color: "#1e7a3c", fontSize: 14, fontWeight: 600 }}>+{money(data.accrued.report_bonus, { decimals: 2 })}</div>
                    </div>
                  )}
                  {Number(data.accrued.bonuses) > 0 && (
                    <div>
                      <div style={{ color: theme.gray, fontSize: 11 }}>{t("Bonuses")}</div>
                      <div style={{ color: "#1e7a3c", fontSize: 14, fontWeight: 600 }}>+{money(data.accrued.bonuses, { decimals: 2 })}</div>
                    </div>
                  )}
                  {Number(data.accrued.advance_taken) > 0 && (
                    <div>
                      <div style={{ color: theme.gray, fontSize: 11 }}>{t("Advance")}</div>
                      <div style={{ color: "#ba1a1a", fontSize: 14, fontWeight: 600 }}>-{money(data.accrued.advance_taken, { decimals: 2 })}</div>
                    </div>
                  )}
                  {Number(data.accrued.rule_deductions) + Number(data.accrued.penalty_deductions) > 0 && (
                    <div>
                      <div style={{ color: theme.gray, fontSize: 11 }}>{t("Deductions")}</div>
                      <div style={{ color: "#ba1a1a", fontSize: 14, fontWeight: 600 }}>
                        {money(Number(data.accrued.rule_deductions) + Number(data.accrued.penalty_deductions), { decimals: 2 })}
                      </div>
                    </div>
                  )}
                </div>

                {/* Every approved plus and minus by name, the moment an admin
                    approves or enters it (Mohamed Said, 30 Oct 2026). */}
                {data.currentSlip && (data.currentSlip.bonuses.length > 0 || data.currentSlip.deductions.length > 0) && (
                  <div style={{ marginTop: 12, borderTop: "1px solid #f0eef4", paddingTop: 8 }}>
                    <div style={{ color: theme.gray, fontSize: 11, marginBottom: 4 }}>{t("Approved this month")}</div>
                    {data.currentSlip.bonuses.map((b, i) => (
                      <div key={"b" + i} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "3px 0" }}>
                        <span style={{ color: theme.navy }}>{b.name}</span>
                        <span style={{ color: "#1e7a3c", fontWeight: 700 }}>+ {money(b.amount, { decimals: 2 })}</span>
                      </div>
                    ))}
                    {data.currentSlip.deductions.map((d, i) => (
                      <div key={"d" + i} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "3px 0" }}>
                        <span style={{ color: theme.navy }}>{d.name}{d.note && <span style={{ color: theme.gray, fontSize: 11 }}> · {d.note}</span>}</span>
                        <span style={{ color: "#ba1a1a", fontWeight: 700 }}>- {money(d.amount, { decimals: 2 })}</span>
                      </div>
                    ))}
                  </div>
                )}

                {Number(data.accrued.overtime_hours) > 0 && data.currentSlip?.overtime_pending && (
                  // Shown but excluded from the figure above, and said so. A
                  // person should not read a total that includes hours nobody
                  // has approved yet and plan around it.
                  <div style={{ fontSize: 11, color: "#8a6d00", marginTop: 10 }}>
                    {t("{hours} overtime hour(s) recorded, still to be approved - not included above.", { hours: formatMoney(data.accrued.overtime_hours, { decimals: 2 }) })}
                  </div>
                )}

                <div style={{ fontSize: 11, color: theme.gray, marginTop: 8 }}>
                  {t("Updates as you sign in and out. Final pay is confirmed on your payslip.")}
                </div>

                {/* Without a roster the pay rule has no denominator, so the
                    whole salary is shown. Saying so beats leaving somebody to
                    reconcile a number against days that were never recorded. */}
                {data.noRoster && (
                  <div style={{ fontSize: 11, color: "#8a6d00", marginTop: 6 }}>
                    {t("No shifts are on your roster this month, so your full monthly salary is shown. Once your shifts are added, this becomes your salary divided by your scheduled days, times the days you signed in and out.")}
                  </div>
                )}

                {/* Every scheduled day of the month and whether it counted.
                    Nourhan could only see the last ten clock events - five
                    days - and reasonably concluded her attendance was being
                    counted from the 10th. Her pay was right all along; she had
                    no way to check it. A person should be able to see the days
                    their own pay is built from without asking anybody. */}
                {data.attendanceDays?.length > 0 && (
                  <div style={{ marginTop: 12, borderTop: "1px solid #eceaf1", paddingTop: 10 }}>
                    <div style={{ fontSize: 11, color: theme.gray, marginBottom: 6 }}>
                      {t("Your days this month")} &middot;{" "}
                      {t("{n} of {total} counted", { n: data.attendanceDays.filter((d) => d.counted).length, total: data.attendanceDays.length })}
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                      {data.attendanceDays.map((d) => {
                        const missingOut = d.signed_in && !d.signed_out;
                        // Worked but never rostered. Marked differently rather
                        // than shown as an ordinary day, because it is the
                        // thing that needs correcting on the roster.
                        const offRoster = d.counted && !d.scheduled;
                        return (
                          <span
                            key={d.date}
                            title={
                              offRoster
                                ? t("{date} - you worked this day but it is not on your roster", { date: d.date })
                                : d.counted
                                ? t("{date} - signed in and out, counted", { date: d.date })
                                : missingOut
                                ? t("{date} - signed in but no sign-out, so it is not counted yet", { date: d.date })
                                : t("{date} - no sign-in recorded", { date: d.date })
                            }
                            style={{
                              fontSize: 11, fontWeight: 700, padding: "3px 7px", borderRadius: 6,
                              background: offRoster ? "#eef2fb" : d.counted ? "#e8f5ec" : missingOut ? "#fffaf0" : "#fdecec",
                              color: offRoster ? "#33478a" : d.counted ? "#1e7a3c" : missingOut ? "#8a6d00" : "#ba1a1a",
                            }}
                          >
                            {Number(d.date.slice(8, 10))}
                          </span>
                        );
                      })}
                    </div>
                    <div style={{ fontSize: 10, color: theme.gray, marginTop: 6 }}>
                      {t("Green counted · blue worked but not on your roster · amber signed in but no sign-out · red no sign-in. A day counts once both are recorded.")}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Three equal rows made the monthly figure - the one anybody
                actually checks - no more prominent than a derived annual total.
                The monthly pay leads; the rest supports it. */}
            <div style={{ background: "#fff", border: "1px solid #eceaf1", borderRadius: 14, padding: 18, marginBottom: 20 }}>
              {/* An hourly employee has no fixed or variable salary, so this
                  card showed 0 EGP and an annual base of 0 - which reads as an
                  error about their own pay. It now states their rate instead. */}
              <div style={{ color: theme.gray, fontSize: 13, marginBottom: 6 }}>
                {data.employee?.hourly_rate ? t("Your hourly rate") : t("Monthly salary")}
              </div>
              <div style={{ color: theme.navy, fontSize: 28, fontWeight: 700, letterSpacing: "-0.02em" }}>
                {data.employee?.hourly_rate
                  ? money(data.employee.hourly_rate, { decimals: 2 })
                  : money(
                      Number(data.employee?.fixed_salary || 0) + Number(data.employee?.variable_salary || 0),
                      { decimals: 2 }
                    )}{" "}
                <span style={{ fontSize: 15, fontWeight: 600, color: theme.gray }}>
                  {data.employee?.hourly_rate ? t("EGP per hour") : t("EGP")}
                </span>
              </div>
              <div style={{ display: "flex", gap: 20, marginTop: 14, flexWrap: "wrap" }} hidden={!!data.employee?.hourly_rate}>
                <div>
                  <div style={{ color: theme.gray, fontSize: 11 }}>{t("Fixed")}</div>
                  <div style={{ color: theme.navy, fontSize: 14, fontWeight: 600 }}>
                    {money(data.employee?.fixed_salary, { decimals: 2 })}
                  </div>
                </div>
                <div>
                  <div style={{ color: theme.gray, fontSize: 11 }}>{t("Variable")}</div>
                  <div style={{ color: theme.navy, fontSize: 14, fontWeight: 600 }}>
                    {money(data.employee?.variable_salary, { decimals: 2 })}
                  </div>
                </div>
                <div>
                  <div style={{ color: theme.gray, fontSize: 11 }}>{t("Annual base")}</div>
                  <div style={{ color: theme.navy, fontSize: 14, fontWeight: 600 }}>{annualBase}</div>
                </div>
              </div>
            </div>

            <h3 style={{ color: theme.navy, marginTop: 20, marginBottom: 10, fontSize: 15 }}>{t("Recent Activity")}</h3>
            {data.events.length === 0 && <div style={cardStyle}>{t("No sign in/out activity yet.")}</div>}
            {data.events.map((e) => (
              <div key={e.id} style={cardStyle}>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span style={{ fontWeight: 600, color: theme.navy, textTransform: "capitalize" }}>{isAr ? tCode(e.event_type) : e.event_type}</span>
                  <span style={{ fontSize: 12, color: theme.gray }}>{new Date(e.event_time).toLocaleString()}</span>
                </div>
                <div style={{ fontSize: 11, color: theme.gray, marginTop: 4 }}>
                  {e.lat && (
                    <div>
                      {e.address && <span>{e.address}</span>}
                      {e.lat && (
                        <a href={`https://maps.google.com/?q=${e.lat},${e.lng}`} target="_blank" rel="noreferrer" style={{ color: theme.gold, marginInlineStart: e.address ? 6 : 0 }}>
                          {t("View on map")}
                        </a>
                      )}
                    </div>
                  )}
                  {e.ip_address && <span>IP {e.ip_address}</span>}
                </div>
              </div>
            ))}
          </>
        )}

        {tab === "payslips" && (
          <>
            {payGate}
            {data.currentSlip && <SlipCard slip={data.currentSlip} live money={money} />}
            {data.payslips.length === 0 && !data.currentSlip && <div style={cardStyle}>{t("No payslips generated yet.")}</div>}
            {data.payslips.map((p) => (
              <SlipCard key={p.id} money={money} slip={{
                period: String(p.period).slice(0, 7),
                pay_basis: p.pay_basis,
                paid_hours: Number(p.paid_hours || 0),
                base: Number(p.gross_pay || 0) - Number(p.report_bonus || 0) - Number(p.raw_data_bonus || 0),
                report_bonus: Number(p.report_bonus || 0),
                raw_data_bonus: Number(p.raw_data_bonus || 0),
                bonuses: p.bonuses || [],
                deductions: (p.deductions || []).filter((d) => d.source !== "cap"),
                deferred: (p.deductions || []).filter((d) => d.source === "cap").reduce((s, d) => s + Number(d.deferred || 0), 0),
                advance: 0,
                net: Number(p.net_total || 0),
                paid_at: p.paid_at || null,
                paid_method: p.paid_method || null,
              }} />
            ))}
          </>
        )}

        {tab === "schedule" && <ScheduleTab schedule={data.schedule} />}
        {tab === "swaps" && <SwapsTab onChanged={load} />}
        {tab === "attendance" && <AttendanceFixTab />}

        {tab === "vacations" && <VacationsTab leaveRequests={data.leaveRequests} onSubmitted={load} />}
        {tab === "excuses" && <ExcusesTab excuseRules={data.excuseRules} excuseSubmissions={data.excuseSubmissions} onSubmitted={load} />}
        {tab === "transfers" && <TransfersTab incomingTransfers={data.incomingTransfers} cashBalances={data.cashBalances} cashMovements={data.cashMovements} onReviewed={load} />}
      </div>

      {captureEventType && (
        <FaceLocationCapture
          eventType={captureEventType}
          onCancel={() => setCaptureEventType(null)}
          onReady={handleClockDone}
        />
      )}
    </div>
  );
}

function FaceLocationCapture({ eventType, onCancel, onReady }) {
  const { t, isAr } = useT();
  const [status, setStatus] = useState("Getting your location...");
  const [warning, setWarning] = useState(null); // { reasons, locationMessage, faceMessage }
  const [confirming, setConfirming] = useState(false);
  const videoElRef = useRef(null);
  const canvasElRef = useRef(null);
  const streamRef = useRef(null);
  const locationRef = useRef(null);
  const pendingRef = useRef(null); // last attempt's { lat, lng, faceDescriptor, faceCaptureBase64 }
  const NO_FACE_MAX_ATTEMPTS = 2;
  const MISMATCH_MAX_ATTEMPTS = 2;

  useEffect(() => {
    let cancelled = false;

    function stopStream() {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    }

    async function submitAttempt(payload, overrideConfirmed) {
      const res = await fetch("/api/portal/employee/clock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventType, ...payload, overrideConfirmed }),
      });
      return { ok: res.ok, data: await res.json() };
    }

    function finishDone(result) {
      stopStream();
      onReady(result);
    }

    async function captureAndVerify(noFaceAttempt, mismatchAttempt) {
      if (cancelled || !videoElRef.current || !locationRef.current) return;
      setStatus("Verifying...");
      const canvas = canvasElRef.current;
      canvas.width = videoElRef.current.videoWidth || 320;
      canvas.height = videoElRef.current.videoHeight || 240;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(videoElRef.current, 0, 0, canvas.width, canvas.height);

      let descriptor = null;
      try {
        descriptor = await extractDescriptor(canvas);
      } catch {
        descriptor = null;
      }
      if (cancelled) return;

      if (!descriptor) {
        const nextAttempt = noFaceAttempt + 1;
        if (nextAttempt < NO_FACE_MAX_ATTEMPTS) {
          setStatus(tx("No face detected, trying again... ({n}/{max})", { n: nextAttempt, max: NO_FACE_MAX_ATTEMPTS }));
          setTimeout(() => !cancelled && captureAndVerify(nextAttempt, mismatchAttempt), 1200);
          return;
        }
        // Truly no face found after retrying - proceed with location only,
        // same as before: never let a camera issue block a real clock-in.
        descriptor = null;
      }

      const captureBase64 = canvas.toDataURL("image/jpeg", 0.8).split(",")[1];
      const payload = { lat: locationRef.current.lat, lng: locationRef.current.lng, faceDescriptor: descriptor, faceCaptureBase64: captureBase64 };
      pendingRef.current = payload;

      const { data } = await submitAttempt(payload, false);
      if (cancelled) return;

      if (!data.needsConfirmation) {
        finishDone(data);
        return;
      }

      // Only silently retry when it's specifically an unmatched-face issue on
      // an attempt that hasn't been retried yet - a fresh frame sometimes
      // fixes a bad angle or lighting. Location doesn't get this retry: GPS
      // reading again isn't going to change where someone actually is.
      const faceOnly = data.reasons.includes("face") && !data.reasons.includes("location");
      const nextMismatchAttempt = mismatchAttempt + 1;
      if (faceOnly && nextMismatchAttempt < MISMATCH_MAX_ATTEMPTS) {
        setStatus("Having trouble confirming your face, trying once more...");
        setTimeout(() => !cancelled && captureAndVerify(0, nextMismatchAttempt), 1200);
        return;
      }

      setWarning(data);
      setStatus("");
    }

    async function init() {
      if (!navigator.geolocation) {
        setStatus("Geolocation isn't available on this device.");
        return;
      }
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          if (cancelled) return;
          locationRef.current = { lat: pos.coords.latitude, lng: pos.coords.longitude };
          setStatus("Loading face verification...");
          try {
            await loadFaceModels();
          } catch {
            // Models failing to load shouldn't block attendance - proceed to camera anyway,
            // a failed descriptor extraction downstream will just mark this as unverified.
          }
          if (cancelled) return;
          try {
            const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" } });
            if (cancelled) {
              stream.getTracks().forEach((t) => t.stop());
              return;
            }
            streamRef.current = stream;
            if (videoElRef.current) {
              videoElRef.current.srcObject = stream;
              await videoElRef.current.play();
            }
            setStatus("Look at the camera...");
            setTimeout(() => !cancelled && captureAndVerify(0, 0), 1200);
          } catch {
            // No camera access - still check location/write via the same
            // endpoint, with no face data attached (server marks not_enrolled
            // or leaves it as-is; a location issue can still trigger a warning).
            setStatus("Camera permission denied - continuing with location only.");
            const payload = { lat: locationRef.current.lat, lng: locationRef.current.lng, faceDescriptor: null, faceCaptureBase64: null };
            pendingRef.current = payload;
            const { data } = await submitAttempt(payload, false);
            if (cancelled) return;
            if (!data.needsConfirmation) {
              finishDone(data);
            } else {
              setWarning(data);
              setStatus("");
            }
          }
        },
        () => {
          if (!cancelled) setStatus("Location permission is required to sign in or out.");
        }
      );
    }

    init();
    return () => {
      cancelled = true;
      stopStream();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleConfirmAnyway() {
    if (!pendingRef.current) return;
    setConfirming(true);
    const res = await fetch("/api/portal/employee/clock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ eventType, ...pendingRef.current, overrideConfirmed: true }),
    });
    const data = await res.json();
    setConfirming(false);
    if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
    onReady(data);
  }

  function handleCancel() {
    if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
    onCancel();
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(18,11,56,0.85)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200 }}>
      <div style={{ background: "#fff", borderRadius: 16, padding: 24, width: 340, maxWidth: "90vw", textAlign: "center" }}>
        <h3 style={{ color: theme.navy, marginTop: 0, textTransform: "capitalize" }}>{eventType === "login" ? t("Sign In") : t("Sign Out")}</h3>

        {!warning && (
          <>
            <div style={{ width: 240, height: 180, margin: "0 auto 12px", borderRadius: 12, overflow: "hidden", background: "#111", position: "relative" }}>
              <video ref={videoElRef} muted playsInline style={{ width: "100%", height: "100%", objectFit: "cover", transform: "scaleX(-1)" }} />
            </div>
            <canvas ref={canvasElRef} style={{ display: "none" }} />
            <p style={{ fontSize: 13, color: theme.gray }}>{t(status)}</p>
            <button onClick={handleCancel} style={{ marginTop: 8, padding: "8px 20px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, fontWeight: 600, cursor: "pointer" }}>
              {t("Cancel")}
            </button>
          </>
        )}

        {warning && (
          <div>
            <div style={{ fontSize: 32, marginBottom: 8 }}>&#9888;&#65039;</div>
            {warning.locationMessage && (
              <p style={{ fontSize: 13, color: "#202124", textAlign: "start", background: "#fff8e1", border: "1px solid #f0d98c", borderRadius: 10, padding: "10px 12px", marginBottom: warning.faceMessage ? 8 : 16 }}>
                {/* Rebuilt from the distance in Arabic; the server's English
                    sentence is shown as-is otherwise. */}
                {isAr && warning.distance != null
                  ? t("You appear to be about {m}m away from the clinic, not at it. If you continue, this will be recorded as an outside-location sign-in and may be reviewed for attendance purposes. Only confirm if you are certain you are at the correct location.", { m: warning.distance })
                  : warning.locationMessage}
              </p>
            )}
            {warning.faceMessage && (
              <p style={{ fontSize: 13, color: "#202124", textAlign: "start", background: "#fff8e1", border: "1px solid #f0d98c", borderRadius: 10, padding: "10px 12px", marginBottom: 16 }}>
                {t(warning.faceMessage)}
              </p>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button
                onClick={handleCancel}
                disabled={confirming}
                style={{ flex: 1, padding: "10px 0", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, fontWeight: 600, cursor: "pointer", fontSize: 13 }}
              >
                {t("Cancel")}
              </button>
              <button
                onClick={handleConfirmAnyway}
                disabled={confirming}
                style={{ flex: 1, padding: "10px 0", borderRadius: 8, border: "none", background: "#ba1a1a", color: "#fff", fontWeight: 700, cursor: "pointer", fontSize: 13 }}
              >
                {confirming ? t("Confirming...") : t("Yes, Confirm")}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ScheduleTab({ schedule }) {
  const { t } = useT();
  const [hideOffs, setHideOffs] = useState(false);

  if (!schedule || schedule.length === 0) {
    return <div style={cardStyle}>{t("No schedule has been set for you yet, check with HR.")}</div>;
  }
  const visible = hideOffs ? schedule.filter((d) => !d.is_day_off) : schedule;
  const grouped = {};
  for (const d of visible) {
    const monthKey = d.work_date.slice(0, 7);
    grouped[monthKey] = grouped[monthKey] || [];
    grouped[monthKey].push(d);
  }
  return (
    <div>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: theme.navy, marginBottom: 14, cursor: "pointer" }}>
        <input type="checkbox" checked={hideOffs} onChange={(e) => setHideOffs(e.target.checked)} />
        {t("Show scheduled shifts only, hide days off")}
      </label>
      {visible.length === 0 && <div style={cardStyle}>{t("No scheduled shifts in this view - every upcoming day is a day off.")}</div>}
      {Object.entries(grouped).map(([month, days]) => (
        <div key={month} style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: theme.gray, marginBottom: 8, textTransform: "uppercase" }}>
            {new Date(month + "-01").toLocaleDateString(dateLocale("en-US"), { month: "long", year: "numeric" })}
          </div>
          {days.map((d) => {
            const dow = new Date(d.work_date + "T00:00:00").toLocaleDateString(dateLocale("en-US"), { weekday: "short" });
            return (
              <div key={d.id} style={{ ...cardStyle, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: 13, color: theme.navy, fontWeight: 600 }}>{dow}, {d.work_date}</span>
                {d.is_day_off ? (
                  <span style={{ fontSize: 11, padding: "3px 10px", borderRadius: 999, background: "#f0f0f0", color: "#888", fontWeight: 700 }}>{t("Day Off")}</span>
                ) : (
                  <span style={{ fontSize: 13, color: theme.gray }}>{d.start_time?.slice(0, 5)} – {d.end_time?.slice(0, 5)}</span>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function VacationsTab({ leaveRequests, onSubmitted }) {
  const { t, tCode, isAr } = useT();
  const [showForm, setShowForm] = useState(false);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit() {
    if (!startDate || !endDate) {
      setError(tx("Start and end dates are required."));
      return;
    }
    setSaving(true);
    setError("");
    const res = await fetch("/api/portal/employee/leave-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ startDate, endDate, reason }),
    });
    setSaving(false);
    if (!res.ok) {
      setError(tx("Could not submit request."));
      return;
    }
    setShowForm(false);
    setStartDate("");
    setEndDate("");
    setReason("");
    onSubmitted();
  }

  const statusColor = { pending: "#a97c00", approved: "#2e7d32", rejected: "#ba1a1a" };
  const statusBg = { pending: "#fff8e1", approved: "#e8f5e9", rejected: "#fdecea" };

  return (
    <div>
      {!showForm && (
        <button onClick={() => setShowForm(true)} style={{ width: "100%", padding: "12px 0", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, cursor: "pointer", marginBottom: 16 }}>
          {t("+ Request Vacation")}
        </button>
      )}
      {showForm && (
        <div style={cardStyle}>
          <label style={labelStyle}>{t("Start Date")}</label>
          <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} style={inp} />
          <label style={labelStyle}>{t("End Date")}</label>
          <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} style={inp} />
          <label style={labelStyle}>{t("Reason (optional)")}</label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} style={inp} placeholder={t("e.g., Family trip")} />
          {error && <p style={{ color: "#ba1a1a", fontSize: 12 }}>{t(error)}</p>}
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={() => setShowForm(false)} style={{ flex: 1, padding: "10px 0", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, cursor: "pointer" }}>{t("Cancel")}</button>
            <button onClick={handleSubmit} disabled={saving} style={{ flex: 1, padding: "10px 0", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, cursor: "pointer" }}>
              {saving ? t("Submitting...") : t("Submit")}
            </button>
          </div>
        </div>
      )}

      {leaveRequests.length === 0 && !showForm && <div style={cardStyle}>{t("No vacation requests yet.")}</div>}
      {leaveRequests.map((r) => (
        <div key={r.id} style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 13, color: theme.navy, fontWeight: 600 }}>{r.start_date} {isAr ? "\u2190" : "\u2192"} {r.end_date}</span>
            <span style={{ fontSize: 11, padding: "2px 10px", borderRadius: 999, background: statusBg[r.status], color: statusColor[r.status], fontWeight: 700, textTransform: "capitalize" }}>{isAr ? tCode(r.status) : r.status}</span>
          </div>
          {r.reason && <div style={{ fontSize: 12, color: theme.gray, marginTop: 4 }}>{r.reason}</div>}
        </div>
      ))}
    </div>
  );
}

function ExcusesTab({ excuseRules, excuseSubmissions, onSubmitted }) {
  const { t, tCode, isAr } = useT();
  const [showForm, setShowForm] = useState(false);
  const [excuseRuleId, setExcuseRuleId] = useState("");
  const [excuseDate, setExcuseDate] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit() {
    if (!excuseRuleId) {
      setError(tx("Pick an excuse type."));
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(excuseDate)) {
      setError(tx("Pick the date of the excuse."));
      return;
    }
    setSaving(true);
    setError("");
    const res = await fetch("/api/portal/employee/excuse-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ excuseRuleId, excuseDate, note }),
    });
    setSaving(false);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      setError(j.error || tx("Could not submit excuse."));
      return;
    }
    setShowForm(false);
    setExcuseRuleId("");
    setExcuseDate("");
    setNote("");
    onSubmitted();
  }

  const statusColor = { pending: "#a97c00", approved: "#2e7d32", rejected: "#ba1a1a" };
  const statusBg = { pending: "#fff8e1", approved: "#e8f5e9", rejected: "#fdecea" };

  return (
    <div>
      {!showForm && (
        <button onClick={() => setShowForm(true)} style={{ width: "100%", padding: "12px 0", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, cursor: "pointer", marginBottom: 16 }}>
          {t("+ Submit Excuse")}
        </button>
      )}
      {showForm && (
        <div style={cardStyle}>
          <label style={labelStyle}>{t("Excuse Type")}</label>
          <select value={excuseRuleId} onChange={(e) => setExcuseRuleId(e.target.value)} style={inp}>
            <option value="">{t("Select excuse type...")}</option>
            {excuseRules.map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
          </select>
          <label style={labelStyle}>{t("Date of the excuse")}</label>
          <input type="date" required value={excuseDate} onChange={(e) => setExcuseDate(e.target.value)} style={inp} />
          <label style={labelStyle}>{t("Note (optional)")}</label>
          <input value={note} onChange={(e) => setNote(e.target.value)} style={inp} placeholder={t("Add any detail for admin to review")} />
          {error && <p style={{ color: "#ba1a1a", fontSize: 12 }}>{t(error)}</p>}
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={() => setShowForm(false)} style={{ flex: 1, padding: "10px 0", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, cursor: "pointer" }}>{t("Cancel")}</button>
            <button onClick={handleSubmit} disabled={saving} style={{ flex: 1, padding: "10px 0", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, cursor: "pointer" }}>
              {saving ? t("Submitting...") : t("Submit")}
            </button>
          </div>
        </div>
      )}

      {excuseSubmissions.length === 0 && !showForm && <div style={cardStyle}>{t("No excuses submitted yet.")}</div>}
      {excuseSubmissions.map((s) => (
        <div key={s.id} style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 13, color: theme.navy, fontWeight: 600 }}>{s.excuse_rules?.name || t("Excuse")}</span>
            <span style={{ fontSize: 11, padding: "2px 10px", borderRadius: 999, background: statusBg[s.status], color: statusColor[s.status], fontWeight: 700, textTransform: "capitalize" }}>{isAr ? tCode(s.status) : s.status}</span>
          </div>
          {s.excuse_date && (
            <div style={{ fontSize: 12, color: theme.navy, marginTop: 4 }}>
              {t("Date of the excuse")}: <strong>{String(s.excuse_date).slice(0, 10)}</strong>
            </div>
          )}
          {s.note && <div style={{ fontSize: 12, color: theme.gray, marginTop: 4 }}>{s.note}</div>}
          <div style={{ fontSize: 11, color: theme.gray, marginTop: 4 }}>{t("Submitted {date}", { date: new Date(s.created_at).toLocaleDateString() })}</div>
        </div>
      ))}
    </div>
  );
}

function TransfersTab({ incomingTransfers, cashBalances, cashMovements, onReviewed }) {
  const { t, tCode, isAr } = useT();
  const [busyId, setBusyId] = useState(null);
  const statusColor = { pending: "#a97c00", confirmed: "#2e7d32", rejected: "#ba1a1a" };
  const statusBg = { pending: "#fff8e1", confirmed: "#e8f5e9", rejected: "#fdecea" };

  async function review(transferId, action) {
    setBusyId(transferId);
    await fetch("/api/portal/employee/confirm-transfer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transferId, action }),
    });
    setBusyId(null);
    onReviewed();
  }

  const pending = incomingTransfers.filter((tr) => tr.status === "pending");
  const reviewed = incomingTransfers.filter((tr) => tr.status !== "pending");

  return (
    <div>
      {/* The employee's own cash position, brought here from the dashboard.
          They are the person answerable for this money, so they should be able
          to see it without an admin opening a page for them. Read-only: money
          still moves through the dashboard, where it is logged and confirmed. */}
      <div style={cardStyle}>
        <div style={{ fontWeight: 700, color: theme.navy, marginBottom: 10 }}>{t("My Cash In Hand")}</div>
        {(cashBalances || []).filter((b) => Number(b.balance) !== 0).length === 0 ? (
          <div style={{ fontSize: 13, color: theme.gray }}>{t("You are not holding any cash right now.")}</div>
        ) : (
          (cashBalances || [])
            .filter((b) => Number(b.balance) !== 0)
            .map((b) => (
              <div key={b.brand} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid #f4f4f4" }}>
                <span style={{ color: theme.navy, fontSize: 13 }}>{t(BRAND_LABEL[b.brand] || b.brand)}</span>
                <span style={{ color: theme.gold, fontWeight: 700 }}>{t("{amount} EGP", { amount: Number(b.balance).toLocaleString() })}</span>
              </div>
            ))
        )}
      </div>

      {(cashMovements || []).length > 0 && (
        <div style={cardStyle}>
          <div style={{ fontWeight: 700, color: theme.navy, marginBottom: 10 }}>{t("My Recent Cash Movements")}</div>
          {cashMovements.map((m) => (
            <div key={m.id} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "6px 0", borderBottom: "1px solid #f4f4f4" }}>
              <div>
                <div style={{ color: theme.navy, fontSize: 13 }}>{MOVEMENT_LABEL[m.type] ? t(MOVEMENT_LABEL[m.type]) : (isAr ? tCode(m.type) : m.type)}</div>
                <div style={{ color: theme.gray, fontSize: 11 }}>
                  {t(BRAND_LABEL[m.brand] || m.brand)} &middot; {m.entry_date || (m.created_at || "").slice(0, 10)}
                  {m.note ? ` · ${m.note}` : ""}
                </div>
              </div>
              <div style={{ color: theme.navy, fontWeight: 600, whiteSpace: "nowrap" }}>{t("{amount} EGP", { amount: Number(m.amount).toLocaleString() })}</div>
            </div>
          ))}
        </div>
      )}

      {pending.length === 0 && reviewed.length === 0 && <div style={cardStyle}>{t("No cash transfers to you yet.")}</div>}
      {pending.map((tr) => (
        <div key={tr.id} style={{ ...cardStyle, border: `1px solid ${theme.gold}` }}>
          <div style={{ fontSize: 13, color: theme.navy, marginBottom: 8 }}>
            {richText(t("{name} wants to hand you {amount} in cash"), {
              name: <strong>{tr.from_employee?.name}</strong>,
              amount: <strong><Ltr>{t("{amount} EGP", { amount: Number(tr.amount).toLocaleString() })}</Ltr></strong>,
            })}
            {tr.note && <div style={{ fontSize: 12, color: theme.gray, marginTop: 2 }}>{tr.note}</div>}
          </div>
          <p style={{ fontSize: 11, color: theme.gray, marginTop: -4, marginBottom: 10 }}>
            {t("Only confirm once you've actually received this cash in hand.")}
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={() => review(tr.id, "reject")}
              disabled={busyId === tr.id}
              style={{ flex: 1, padding: "10px 0", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, cursor: "pointer", fontSize: 13 }}
            >
              {t("I did not receive this")}
            </button>
            <button
              onClick={() => review(tr.id, "confirm")}
              disabled={busyId === tr.id}
              style={{ flex: 1, padding: "10px 0", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, cursor: "pointer", fontSize: 13 }}
            >
              {busyId === tr.id ? t("Confirming...") : t("Yes, I received it")}
            </button>
          </div>
        </div>
      ))}
      {reviewed.map((tr) => (
        <div key={tr.id} style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 13, color: theme.navy, fontWeight: 600 }}>{tr.from_employee?.name} {isAr ? "\u2190" : "\u2192"} <Ltr>{t("{amount} EGP", { amount: Number(tr.amount).toLocaleString() })}</Ltr></span>
            <span style={{ fontSize: 11, padding: "2px 10px", borderRadius: 999, background: statusBg[tr.status], color: statusColor[tr.status], fontWeight: 700, textTransform: "capitalize" }}>{isAr ? tCode(tr.status) : tr.status}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function Row({ label, value, bold }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", fontSize: 13 }}>
      <span style={{ color: theme.gray }}>{label}</span>
      <span style={{ color: theme.navy, fontWeight: bold ? 700 : 600 }}>{value}</span>
    </div>
  );
}

// One month of pay, opened by tapping it: the expected pay, then every approved
// plus and minus by name, then the net. Mohamed Said, 30 Oct 2026.
function SlipCard({ slip, live, money }) {
  const { t } = useT();
  const egp = (v) => t("{amount} EGP", { amount: v });
  const [open, setOpen] = useState(!!live);
  const line = (label, value, color, sub) => (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "5px 0", borderTop: "1px solid #f2f2f2", fontSize: 13 }}>
      <span style={{ color: theme.navy }}>{label}{sub && <div style={{ fontSize: 11, color: theme.gray }}>{sub}</div>}</span>
      <span style={{ fontWeight: 700, color: color || theme.navy, whiteSpace: "nowrap" }}>{value}</span>
    </div>
  );
  return (
    <div style={{ ...cardStyle, cursor: "pointer" }} onClick={() => setOpen(!open)}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ fontWeight: 600, color: theme.navy }}>
          {slip.period}
          {live && <span style={{ fontSize: 10, fontWeight: 700, color: "#a97c00", background: "#fff8e1", padding: "2px 8px", borderRadius: 999, marginInlineStart: 8 }}>{t("This month · not final")}</span>}
        </span>
        <span style={{ fontWeight: 700, color: theme.navy }}>{egp(money(slip.net, { decimals: 2 }))} {open ? "▲" : "▼"}</span>
      </div>
      {open && (
        <div style={{ marginTop: 10 }} onClick={(e) => e.stopPropagation()}>
          {line(
            t("Expected pay"),
            egp(money(slip.base, { decimals: 2 })),
            null,
            slip.pay_basis === "hourly" && slip.paid_hours ? t("{n} hours", { n: money(slip.paid_hours, { decimals: 2 }) }) : null
          )}
          {slip.report_bonus > 0 && line(t("Report bonus"), `+ ${egp(money(slip.report_bonus, { decimals: 2 }))}`, "#1e7a3c")}
          {slip.raw_data_bonus > 0 && line(t("Raw data bonus"), `+ ${egp(money(slip.raw_data_bonus, { decimals: 2 }))}`, "#1e7a3c")}
          {slip.bonuses.map((b, i) => <Fragment key={"b" + i}>{line(b.name, `+ ${egp(money(b.amount, { decimals: 2 }))}`, "#1e7a3c")}</Fragment>)}
          {slip.deductions.map((d, i) => <Fragment key={"d" + i}>{line(d.name, `- ${egp(money(d.amount, { decimals: 2 }))}`, "#ba1a1a", d.note)}</Fragment>)}
          {slip.deferred > 0 && line(t("Moved to next month (deduction cap)"), egp(money(slip.deferred, { decimals: 2 })), theme.gray)}
          {slip.advance > 0 && line(t("Advance repayment"), `- ${egp(money(slip.advance, { decimals: 2 }))}`, "#ba1a1a")}
          <div style={{ display: "flex", justifyContent: "space-between", borderTop: `2px solid ${theme.navy}`, marginTop: 6, paddingTop: 8, fontWeight: 800, color: theme.navy }}>
            <span>{t("Net pay")}</span>
            <span>{egp(money(slip.net, { decimals: 2 }))}</span>
          </div>
          <div style={{ fontSize: 11, color: theme.gray, marginTop: 6 }}>
            {live
              ? t("Only items an admin has approved are included. This can still change until the payslip is issued.")
              : slip.paid_at
              ? t("Paid on {date} via {method}", {
                  date: new Date(slip.paid_at).toLocaleDateString(dateLocale("en-GB"), { day: "numeric", month: "short", year: "numeric" }),
                  method: t(({ cash: "Cash", instapay: "InstaPay", wallet: "Wallet", bank_transfer: "Bank transfer", visa: "Visa" })[slip.paid_method] || slip.paid_method),
                })
              : t("Issued payslip, not paid yet. Only approved items are included.")}
          </div>
        </div>
      )}
    </div>
  );
}

const cardStyle = { background: "#fff", borderRadius: 12, padding: 14, marginBottom: 8, boxShadow: "0 2px 10px rgba(39,33,77,0.05)" };
const labelStyle = { fontSize: 12, fontWeight: 600, color: "#27214D", display: "block", marginBottom: 6 };
const inp = { width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid #ddd", fontSize: 14, boxSizing: "border-box", marginBottom: 14 };

// ---------------------------------------------------------------------------
// Shift swaps
//
// A swap is proposed against two specific, existing scheduled days: one of
// mine, one of a named colleague's. It only takes effect when that colleague
// accepts - at which point the two days trade owners.
// ---------------------------------------------------------------------------
function describeDay(d) {
  if (!d) return "-";
  const dow = new Date(d.work_date + "T00:00:00").toLocaleDateString(dateLocale("en-US"), { weekday: "short" });
  if (d.is_day_off) return `${dow} ${d.work_date} · ${tx("Day Off")}`;
  return `${dow} ${d.work_date} · ${d.start_time?.slice(0, 5)}-${d.end_time?.slice(0, 5)}`;
}

const swapBadge = {
  pending: { bg: "#fff8e1", fg: "#a97c00", label: "Pending" },
  awaiting_admin: { bg: "#e8eefc", fg: "#27214d", label: "Awaiting HR" },
  accepted: { bg: "#e6f4ea", fg: "#1e7a3c", label: "Accepted" },
  rejected: { bg: "#fdecea", fg: "#ba1a1a", label: "Rejected" },
  cancelled: { bg: "#f0f0f0", fg: "#888", label: "Cancelled" },
};

function StatusPill({ status }) {
  const { t } = useT();
  const b = swapBadge[status] || swapBadge.cancelled;
  return (
    <span style={{ fontSize: 11, padding: "3px 10px", borderRadius: 999, background: b.bg, color: b.fg, fontWeight: 700, whiteSpace: "nowrap" }}>
      {t(b.label)}
    </span>
  );
}

function SwapsTab({ onChanged }) {
  const { t, isAr } = useT();
  const [swapData, setSwapData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [myDayId, setMyDayId] = useState("");
  const [colleagueId, setColleagueId] = useState("");
  const [theirDayId, setTheirDayId] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // "swap" trades two days; "cover" hands one day to a free colleague with
  // nothing back (Mohamed Said, 9 Nov 2026).
  const [mode, setMode] = useState("swap");

  useEffect(() => {
    loadSwaps();
  }, []);

  async function loadSwaps() {
    setLoading(true);
    const res = await fetch("/api/portal/employee/swap");
    if (res.ok) setSwapData(await res.json());
    setLoading(false);
  }

  async function submit() {
    setError("");
    if (mode === "cover" ? (!myDayId || !colleagueId) : (!myDayId || !colleagueId || !theirDayId)) {
      setError(mode === "cover" ? tx("Pick the day you need covered and who will cover it.") : tx("Pick your day, a colleague, and the day you want from them."));
      return;
    }
    setBusy(true);
    const res = await fetch("/api/portal/employee/swap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mode === "cover"
        ? { kind: "cover", requesterDayId: myDayId, targetId: colleagueId, note }
        : { requesterDayId: myDayId, targetId: colleagueId, targetDayId: theirDayId, note }),
    });
    const result = await res.json();
    setBusy(false);
    if (!res.ok) {
      setError(result.error || tx("Could not send that request."));
      return;
    }
    setShowForm(false);
    setMyDayId("");
    setColleagueId("");
    setTheirDayId("");
    setNote("");
    loadSwaps();
  }

  async function respond(requestId, action) {
    setError("");
    setBusy(true);
    const res = await fetch("/api/portal/employee/swap/respond", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, action }),
    });
    const result = await res.json();
    setBusy(false);
    if (!res.ok) {
      setError(result.error || tx("Could not update that request."));
      loadSwaps();
      return;
    }
    await loadSwaps();
    // Agreeing no longer rewrites the roster (HR approves that), so the
    // Schedule tab is still accurate - no reload needed.
  }

  if (loading) return <div style={cardStyle}>{t("Loading swaps...")}</div>;
  if (!swapData) return <div style={cardStyle}>{t("Could not load swaps.")}</div>;

  const theirDays = swapData.colleagueDays.filter((d) => d.employee_id === colleagueId);
  // Cover: only my working days, and only colleagues not working that date.
  const coverDay = swapData.myDays.find((d) => d.id === myDayId);
  const freeColleagues = coverDay
    ? swapData.colleagues.filter((c) => !swapData.colleagueDays.some((d) => d.employee_id === c.id && d.work_date === coverDay.work_date && !d.is_day_off))
    : [];
  const isCover = (r) => r.kind === "cover";
  const OPEN = ["pending", "awaiting_admin"];
  const pendingIncoming = swapData.incoming.filter((r) => r.status === "pending");
  const awaitingHr = [...swapData.incoming, ...swapData.outgoing].filter((r) => r.status === "awaiting_admin");
  const history = [...swapData.incoming.filter((r) => !OPEN.includes(r.status)), ...swapData.outgoing.filter((r) => !OPEN.includes(r.status))]
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const pendingOutgoing = swapData.outgoing.filter((r) => r.status === "pending");

  const selectStyle = { width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid #ddd", fontSize: 13, boxSizing: "border-box", marginBottom: 10, background: "#fff" };

  return (
    <div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
        {[["swap", "+ Request a Swap"], ["cover", "+ Cover Shift"]].map(([m, label]) => {
          const on = showForm && mode === m;
          return (
            <button
              key={m}
              onClick={() => {
                if (on) { setShowForm(false); return; }
                setMode(m); setShowForm(true); setMyDayId(""); setColleagueId(""); setTheirDayId(""); setError("");
              }}
              style={{ padding: "10px 18px", borderRadius: 8, border: m === "swap" || on ? "none" : `1px solid ${theme.navy}`, background: m === "swap" || on ? theme.navy : "#fff", color: m === "swap" || on ? "#fff" : theme.navy, fontWeight: 700, fontSize: 13, cursor: "pointer" }}
            >
              {on ? t("Cancel") : t(label)}
            </button>
          );
        })}
      </div>

      {error && <p style={{ color: "#ba1a1a", fontSize: 13 }}>{t(error)}</p>}

      {showForm && mode === "cover" && (
        <div style={{ background: "#faf9fb", borderRadius: 12, padding: 16, marginBottom: 18 }}>
          <p style={{ fontSize: 12, color: theme.navy, margin: "0 0 12px" }}>
            {t("A colleague who is off that day works your shift instead. You don't take a day from them in return.")}
          </p>
          <label style={{ display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 }}>{t("Day I need covered")}</label>
          <select value={myDayId} onChange={(e) => { setMyDayId(e.target.value); setColleagueId(""); }} style={selectStyle}>
            <option value="">{t("Select one of your days...")}</option>
            {swapData.myDays.filter((d) => !d.is_day_off).map((d) => (
              <option key={d.id} value={d.id}>{describeDay(d)}</option>
            ))}
          </select>

          <label style={{ display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 }}>{t("Who will cover it")}</label>
          <select value={colleagueId} onChange={(e) => setColleagueId(e.target.value)} disabled={!myDayId} style={{ ...selectStyle, opacity: myDayId ? 1 : 0.6 }}>
            <option value="">{myDayId ? t("Select a colleague who is off that day...") : t("Pick your day first")}</option>
            {freeColleagues.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          {myDayId && freeColleagues.length === 0 && (
            <p style={{ fontSize: 12, color: "#a97c00", margin: "0 0 10px" }}>{t("Everyone is already working that day.")}</p>
          )}

          <label style={{ display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 }}>{t("Note (optional)")}</label>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("Why you're asking")} style={{ ...selectStyle, marginBottom: 12 }} />

          <button
            onClick={submit}
            disabled={busy}
            style={{ padding: "10px 20px", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, fontSize: 13, cursor: busy ? "wait" : "pointer" }}
          >
            {busy ? t("Sending...") : t("Send Request")}
          </button>
          <p style={{ fontSize: 11, color: theme.gray, margin: "10px 0 0" }}>
            {t("Your colleague has to agree, then HR approves. After that the day is theirs: they are paid for it and you are not.")}
          </p>
        </div>
      )}

      {showForm && mode === "swap" && (
        <div style={{ background: "#faf9fb", borderRadius: 12, padding: 16, marginBottom: 18 }}>
          <label style={{ display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 }}>{t("My day to give up")}</label>
          <select value={myDayId} onChange={(e) => setMyDayId(e.target.value)} style={selectStyle}>
            <option value="">{t("Select one of your days...")}</option>
            {swapData.myDays.map((d) => (
              <option key={d.id} value={d.id}>{describeDay(d)}</option>
            ))}
          </select>

          <label style={{ display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 }}>{t("Swap with")}</label>
          <select
            value={colleagueId}
            onChange={(e) => { setColleagueId(e.target.value); setTheirDayId(""); }}
            style={selectStyle}
          >
            <option value="">{t("Select a colleague...")}</option>
            {swapData.colleagues.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>

          <label style={{ display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 }}>{t("Their day I would take")}</label>
          <select value={theirDayId} onChange={(e) => setTheirDayId(e.target.value)} disabled={!colleagueId} style={{ ...selectStyle, opacity: colleagueId ? 1 : 0.6 }}>
            <option value="">{colleagueId ? t("Select one of their days...") : t("Pick a colleague first")}</option>
            {theirDays.map((d) => (
              <option key={d.id} value={d.id}>{describeDay(d)}</option>
            ))}
          </select>
          {colleagueId && theirDays.length === 0 && (
            <p style={{ fontSize: 12, color: "#a97c00", margin: "0 0 10px" }}>{t("This colleague has no upcoming days scheduled.")}</p>
          )}

          <label style={{ display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 }}>{t("Note (optional)")}</label>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t("Why you're asking")}
            style={{ ...selectStyle, marginBottom: 12 }}
          />

          <button
            onClick={submit}
            disabled={busy}
            style={{ padding: "10px 20px", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, fontSize: 13, cursor: busy ? "wait" : "pointer" }}
          >
            {busy ? t("Sending...") : t("Send Request")}
          </button>
          <p style={{ fontSize: 11, color: theme.gray, margin: "10px 0 0" }}>
            {t("Your colleague has to agree, then HR approves. The schedule only changes after both.")}
          </p>
        </div>
      )}

      <div style={{ fontSize: 12, fontWeight: 700, color: theme.gray, marginBottom: 8, textTransform: "uppercase" }}>
        {t("Waiting on you")}
      </div>
      {pendingIncoming.length === 0 && <div style={cardStyle}>{t("Nothing waiting for your answer.")}</div>}
      {pendingIncoming.map((r) => (
        <div key={r.id} style={cardStyle}>
          <div style={{ fontSize: 13, color: theme.navy, fontWeight: 700, marginBottom: 4 }}>
            {isCover(r) ? t("{name} asks you to cover a shift", { name: r.requester?.name }) : t("{name} wants to swap", { name: r.requester?.name })}
          </div>
          {isCover(r) ? (
            <div style={{ fontSize: 12, color: theme.gray, marginBottom: 8 }}>
              {t("You would work: {day} (nothing given back)", { day: describeDay(r.requester_day) })}
            </div>
          ) : (
            <>
              <div style={{ fontSize: 12, color: theme.gray, marginBottom: 2 }}>
                {t("They give you: {day}", { day: describeDay(r.requester_day) })}
              </div>
              <div style={{ fontSize: 12, color: theme.gray, marginBottom: 8 }}>
                {t("You give them: {day}", { day: describeDay(r.target_day) })}
              </div>
            </>
          )}
          {r.note && <div style={{ fontSize: 12, color: theme.navy, fontStyle: "italic", marginBottom: 8 }}>&ldquo;{r.note}&rdquo;</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={() => respond(r.id, "accept")}
              disabled={busy}
              style={{ padding: "7px 16px", borderRadius: 8, border: "none", background: "#1e7a3c", color: "#fff", fontWeight: 700, fontSize: 12, cursor: "pointer" }}
            >
              {t("Accept")}
            </button>
            <button
              onClick={() => respond(r.id, "reject")}
              disabled={busy}
              style={{ padding: "7px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, fontWeight: 700, fontSize: 12, cursor: "pointer" }}
            >
              {t("Decline")}
            </button>
          </div>
        </div>
      ))}

      {awaitingHr.length > 0 && (
        <>
          <div style={{ fontSize: 12, fontWeight: 700, color: theme.gray, margin: "18px 0 8px", textTransform: "uppercase" }}>
            {t("Agreed, waiting on HR")}
          </div>
          {awaitingHr.map((r) => (
            <div key={r.id} style={cardStyle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                <span style={{ fontSize: 13, color: theme.navy, fontWeight: 700 }}>
                  {isCover(r)
                    ? t("{b} covers {a}", { a: r.requester?.name || t("You"), b: r.target?.name || t("You") })
                    : <>{r.requester?.name || t("You")} &harr; {r.target?.name || t("You")}</>}
                </span>
                <StatusPill status={r.status} />
              </div>
              <div style={{ fontSize: 12, color: theme.gray }}>
                {isCover(r) ? describeDay(r.requester_day) : <>{describeDay(r.requester_day)} &harr; {describeDay(r.target_day)}</>}
              </div>
              <div style={{ fontSize: 11, color: "#a97c00", marginTop: 6 }}>
                {t("Both of you agreed. Your roster stays as-is until HR approves.")}
              </div>
            </div>
          ))}
        </>
      )}

      <div style={{ fontSize: 12, fontWeight: 700, color: theme.gray, margin: "18px 0 8px", textTransform: "uppercase" }}>
        {t("Your requests")}
      </div>
      {pendingOutgoing.length === 0 && <div style={cardStyle}>{t("No requests waiting on anyone.")}</div>}
      {pendingOutgoing.map((r) => (
        <div key={r.id} style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
            <span style={{ fontSize: 13, color: theme.navy, fontWeight: 700 }}>{t("Waiting on {name}", { name: r.target?.name })}</span>
            <StatusPill status={r.status} />
          </div>
          <div style={{ fontSize: 12, color: theme.gray, marginBottom: isCover(r) ? 8 : 2 }}>
            {isCover(r) ? t("Cover for: {day}", { day: describeDay(r.requester_day) }) : t("You give up: {day}", { day: describeDay(r.requester_day) })}
          </div>
          {!isCover(r) && <div style={{ fontSize: 12, color: theme.gray, marginBottom: 8 }}>{t("You would take: {day}", { day: describeDay(r.target_day) })}</div>}
          <button
            onClick={() => respond(r.id, "cancel")}
            disabled={busy}
            style={{ padding: "6px 14px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, fontWeight: 700, fontSize: 12, cursor: "pointer" }}
          >
            {t("Cancel Request")}
          </button>
        </div>
      ))}

      {history.length > 0 && (
        <>
          <div style={{ fontSize: 12, fontWeight: 700, color: theme.gray, margin: "18px 0 8px", textTransform: "uppercase" }}>
            {t("History")}
          </div>
          {history.map((r) => (
            <div key={r.id} style={{ ...cardStyle, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <div style={{ fontSize: 13, color: theme.navy, fontWeight: 600 }}>
                  {r.requester?.name || t("You")} {isAr ? "\u2190" : "\u2192"} {r.target?.name || t("You")}
                </div>
                <div style={{ fontSize: 11, color: theme.gray }}>
                  {isCover(r) ? `${t("Cover Shift")} · ${describeDay(r.requester_day)}` : <>{describeDay(r.requester_day)} &harr; {describeDay(r.target_day)}</>}
                </div>
              </div>
              <StatusPill status={r.status} />
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Attendance corrections
//
// Sign-in/out records feed payroll, so nothing here edits them. The employee
// states what was wrong and an admin decides; until then the original record
// stands exactly as the device captured it.
// ---------------------------------------------------------------------------
const FIX_KINDS = [
  { key: "wrong_time", label: "The time is wrong" },
  { key: "wrong_location", label: "It said I was too far from the clinic" },
  { key: "face_not_recognised", label: "My face wasn't recognised" },
  { key: "missing_punch", label: "A sign-in or sign-out is missing entirely" },
  { key: "other", label: "Something else" },
];

const FIX_STATUS = {
  pending: { bg: "#fff8e1", fg: "#a97c00", label: "Waiting on admin" },
  approved: { bg: "#e6f4ea", fg: "#1e7a3c", label: "Approved" },
  rejected: { bg: "#fdecea", fg: "#ba1a1a", label: "Rejected" },
};

function eventLabel(e) {
  if (!e) return "-";
  const when = new Date(e.event_time).toLocaleString(dateLocale("en-GB"), {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
  // "Sign in" here is a clock-in, not an account login, so Arabic comes from
  // the login/logout codes rather than the shared "Sign in" entry.
  const ar = currentLocale() === "ar";
  return `${ar ? txCode(e.event_type) : e.event_type === "login" ? "Sign in" : "Sign out"} — ${when}`;
}

function AttendanceFixTab() {
  const { t, tCode, isAr } = useT();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [f, setF] = useState({ eventId: "", requestKind: "", proposedEventTime: "", proposedEventType: "login", reason: "" });

  useEffect(() => { load(); }, []);

  async function load() {
    setLoading(true);
    const res = await fetch("/api/portal/employee/timeclock-correction");
    if (res.ok) setData(await res.json());
    setLoading(false);
  }

  async function submit() {
    setError("");
    setBusy(true);
    const res = await fetch("/api/portal/employee/timeclock-correction", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(f),
    });
    const j = await res.json();
    setBusy(false);
    if (!res.ok) return setError(j.error || tx("Could not send that request."));
    setShow(false);
    setF({ eventId: "", requestKind: "", proposedEventTime: "", proposedEventType: "login", reason: "" });
    load();
  }

  if (loading) return <div style={cardStyle}>{t("Loading...")}</div>;
  if (!data) return <div style={cardStyle}>{t("Could not load your attendance.")}</div>;

  const missing = f.requestKind === "missing_punch";
  const sel = { width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid #ddd", fontSize: 13, boxSizing: "border-box", marginBottom: 10, background: "#fff" };

  return (
    <div>
      <button onClick={() => setShow((v) => !v)}
        style={{ padding: "10px 18px", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, fontSize: 13, cursor: "pointer", marginBottom: 14 }}>
        {show ? t("Cancel") : t("+ Request a Correction")}
      </button>

      {error && <p style={{ color: "#ba1a1a", fontSize: 13 }}>{t(error)}</p>}

      {show && (
        <div style={{ background: "#faf9fb", borderRadius: 12, padding: 16, marginBottom: 18 }}>
          <label style={fixLbl}>{t("What was wrong?")}</label>
          <select style={sel} value={f.requestKind} onChange={(e) => setF({ ...f, requestKind: e.target.value, eventId: "" })}>
            <option value="">{t("Choose one...")}</option>
            {FIX_KINDS.map((k) => <option key={k.key} value={k.key}>{t(k.label)}</option>)}
          </select>

          {f.requestKind && !missing && (
            <>
              <label style={fixLbl}>{t("Which record?")}</label>
              <select style={sel} value={f.eventId} onChange={(e) => setF({ ...f, eventId: e.target.value })}>
                <option value="">{t("Select the sign-in or sign-out...")}</option>
                {data.events.map((e) => <option key={e.id} value={e.id}>{eventLabel(e)}</option>)}
              </select>
            </>
          )}

          {missing && (
            <>
              <label style={fixLbl}>{t("Was it a sign in or a sign out?")}</label>
              <select style={sel} value={f.proposedEventType} onChange={(e) => setF({ ...f, proposedEventType: e.target.value })}>
                <option value="login">{isAr ? tCode("login") : "Sign in"}</option>
                <option value="logout">{isAr ? tCode("logout") : "Sign out"}</option>
              </select>
            </>
          )}

          {(missing || f.requestKind === "wrong_time") && (
            <>
              <label style={fixLbl}>{missing ? t("When did it actually happen?") : t("What should the time be?")}</label>
              <input type="datetime-local" style={sel} value={f.proposedEventTime}
                onChange={(e) => setF({ ...f, proposedEventTime: e.target.value })} />
            </>
          )}

          <label style={fixLbl}>{t("Explain what happened")}</label>
          <input style={sel} value={f.reason} placeholder={t("So an admin can check it")}
            onChange={(e) => setF({ ...f, reason: e.target.value })} />

          <button onClick={submit} disabled={busy}
            style={{ padding: "10px 20px", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, fontSize: 13, cursor: busy ? "wait" : "pointer" }}>
            {busy ? t("Sending...") : t("Send to Admin")}
          </button>
          <p style={{ fontSize: 11, color: theme.gray, margin: "10px 0 0" }}>
            {t("Your attendance record does not change until an admin approves this.")}
          </p>
        </div>
      )}

      <div style={{ fontSize: 12, fontWeight: 700, color: theme.gray, marginBottom: 8, textTransform: "uppercase" }}>{t("Your requests")}</div>
      {data.requests.length === 0 && <div style={cardStyle}>{t("You haven't asked for any corrections.")}</div>}
      {data.requests.map((r) => {
        const st = FIX_STATUS[r.status] || FIX_STATUS.pending;
        return (
          <div key={r.id} style={cardStyle}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: theme.navy }}>
                {t(FIX_KINDS.find((k) => k.key === r.request_kind)?.label || r.request_kind)}
              </span>
              <span style={{ fontSize: 11, fontWeight: 700, padding: "3px 10px", borderRadius: 999, background: st.bg, color: st.fg, whiteSpace: "nowrap" }}>
                {t(st.label)}
              </span>
            </div>
            <div style={{ fontSize: 12, color: theme.gray }}>{r.reason}</div>
            {r.review_note && <div style={{ fontSize: 12, color: theme.navy, marginTop: 6, fontStyle: "italic" }}>{t("Admin: {note}", { note: r.review_note })}</div>}
          </div>
        );
      })}

      <div style={{ fontSize: 12, fontWeight: 700, color: theme.gray, margin: "18px 0 8px", textTransform: "uppercase" }}>{t("Recent sign in / out")}</div>
      {data.events.slice(0, 12).map((e) => (
        <div key={e.id} style={{ ...cardStyle, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
          <div>
            <div style={{ fontSize: 13, color: theme.navy, fontWeight: 600 }}>{eventLabel(e)}</div>
            <div style={{ fontSize: 11, color: theme.gray }}>
              {e.distance_from_clinic_meters != null && t("{m} m from clinic", { m: Math.round(e.distance_from_clinic_meters) })}
              {e.face_match_status && ` · ${t("face: {status}", { status: isAr ? tCode("face_" + e.face_match_status) : e.face_match_status.replace(/_/g, " ") })}`}
            </div>
            {e.correction_note && <div style={{ fontSize: 11, color: "#1e7a3c", marginTop: 3 }}>{e.correction_note}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

const fixLbl = { display: "block", fontSize: 11, color: "#48464E", fontWeight: 600, marginBottom: 4 };
