// لوحة الأدمن: (1) المحافظ: شحن حساب برقم محفظته مع ظهور اسمه الكامل  (2) الإشعارات الجماعية: نص/صورة/فيديو
import { useState, useEffect, useRef } from "react";
import { collection, query, where, limit, onSnapshot, addDoc, deleteDoc, doc, setDoc, serverTimestamp, orderBy } from "firebase/firestore";
import { T } from "./AdminPro";
import WILAYAS from "./wilayas.json";
import { requestNotificationPermission } from "./firebase";
import { validNo, normNo, fmtNo, imgToB64 as rcptToB64 } from "./WalletUtil";

const FONT = "'IBM Plex Sans Arabic',Cairo,sans-serif";
const uuid = () => (crypto?.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2, 12));
const card = { background: T.panel, border: `1px solid ${T.border}`, borderRadius: 16, padding: 18, marginBottom: 16 };
const inp = { width: "100%", boxSizing: "border-box", background: T.bg, border: `1px solid ${T.border}`, borderRadius: 12, padding: "11px 13px", color: T.text, fontFamily: FONT, fontSize: 14, outline: "none" };
const lab = { fontSize: 12, color: T.muted, fontWeight: 700, margin: "10px 0 5px", display: "block" };
const btn = (bg, dis) => ({ background: dis ? T.border : bg, color: "#fff", border: "none", borderRadius: 12, padding: "12px 18px", fontWeight: 800, fontFamily: FONT, cursor: dis ? "default" : "pointer", fontSize: 14 });
const toD = (v) => v?.toDate?.() || null;

export function WalletAdmin({ db, call, isSuper, adminName, adminUid }) {
  const [no, setNo] = useState("");
  const [info, setInfo] = useState(null); // {name, phone, balance}
  const [st, setSt] = useState("idle"); // idle|checking|ok|bad
  const [msg, setMsg] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [kind, setKind] = useState("credit");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");
  const [logs, setLogs] = useState([]);
  const idem = useRef(uuid());
  const seq = useRef(0);
  const [bf, setBf] = useState("");

  const lookup = async (n) => {
    const my = ++seq.current; setSt("checking"); setMsg(""); setInfo(null);
    try { const r = await call("adminWalletLookup")({ no: n }); if (my === seq.current) { setInfo(r.data); setSt("ok"); } }
    catch (e) { if (my === seq.current) { setSt("bad"); setMsg(e.message || "خطأ"); } }
  };
  useEffect(() => {
    const n = normNo(no); setDone("");
    if (n.length < 12) { setSt("idle"); setInfo(null); setMsg(""); return; }
    if (!validNo(n)) { setSt("bad"); setInfo(null); setMsg("رقم المحفظة غير صحيح (حرف تحقق خاطئ)"); return; }
    lookup(n);
  }, [no]); // eslint-disable-line

  useEffect(() => onSnapshot(query(collection(db, "admin_actions"), where("targetType", "==", "wallet"), limit(60)),
    (s) => setLogs(s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (toD(b.createdAt) || 0) - (toD(a.createdAt) || 0)).slice(0, 30)), () => {}), [db]);

  const amt = Number(amount);
  const ok = st === "ok" && Number.isInteger(amt) && amt > 0 && !busy;
  const submit = async () => {
    const verb = kind === "credit" ? "شحن" : "خصم";
    if (!window.confirm(`${verb} ${amt.toLocaleString()} دج\nالاسم: ${info.name}\nرقم المحفظة: ${fmtNo(no)}\n\nتأكيد؟`)) return;
    setBusy(true); setDone("");
    try {
      const r = await call("adminWalletTopUp")({ no: normNo(no), amount: amt, note, kind, idem: idem.current });
      setDone(`✅ تم ${verb} ${r.data.amount.toLocaleString()} دج — ${r.data.name} — الرصيد الآن ${r.data.balance.toLocaleString()} دج`);
      idem.current = uuid(); setAmount(""); setNote(""); lookup(normNo(no));
      if (r.data.floatLeft != null) setDone((x) => x + ` — بقي في رصيدك لدى الإدارة ${r.data.floatLeft.toLocaleString()} دج`);
    } catch (e) { setDone("❌ " + (e.message || "فشلت العملية")); }
    setBusy(false);
  };
  const backfill = async () => {
    setBf("جارٍ الإنشاء…"); let total = 0;
    try {
      for (const col of ["passengers", "drivers"]) {
        let after = null;
        for (;;) { const r = await call("adminWalletBackfill")({ col, after }); total += r.data.made; setBf(`جارٍ الإنشاء… (${total})`); if (r.data.done || !r.data.last) break; after = r.data.last; }
      }
      setBf(`✅ اكتمل: أُنشئت ${total} محفظة جديدة`);
    } catch (e) { setBf("❌ " + (e.message || "خطأ")); }
  };

  return (
    <div style={{ fontFamily: FONT, color: T.text, maxWidth: 720 }}>
      <div style={{ fontSize: 22, fontWeight: 800, marginBottom: 14 }}>💳 المحافظ — شحن حساب</div>
      {!isSuper && <FloatBadge db={db} adminUid={adminUid} />}
      <div style={card}>
        <span style={lab}>رقم محفظة المستخدم</span>
        <input value={no} onChange={(e) => setNo(e.target.value.toUpperCase())} placeholder="BQXX-XXXX-XXXX" maxLength={16} style={{ ...inp, direction: "ltr", textAlign: "center", letterSpacing: 2, fontWeight: 800, fontSize: 17, borderColor: st === "ok" ? T.ok : st === "bad" ? T.bad : T.border }} />
        <span style={lab}>الاسم الكامل</span>
        <div style={{ ...inp, minHeight: 46, fontWeight: st === "ok" ? 900 : 500, color: st === "ok" ? T.text : T.dim, background: st === "ok" ? T.ok + "18" : T.bg }}>
          {st === "checking" ? "جارٍ التحقق…" : st === "ok" ? `✓ ${info.name}` : st === "bad" ? <span style={{ color: T.bad }}>{msg}</span> : "يظهر تلقائياً بعد إدخال الرقم"}
        </div>
        {st === "ok" && <div style={{ fontSize: 12, color: T.muted, marginTop: 6 }}>الهاتف: <span dir="ltr">{info.phone || "—"}</span> · الرصيد الحالي: <b style={{ color: T.text }}>{(info.balance || 0).toLocaleString()} دج</b></div>}

        <div style={{ display: "flex", gap: 10, marginTop: 4 }}>
          <div style={{ flex: 1 }}><span style={lab}>المبلغ (دج)</span><input value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, "").slice(0, 7))} inputMode="numeric" style={{ ...inp, direction: "ltr", textAlign: "center", fontWeight: 900, fontSize: 18 }} /></div>
          {isSuper && <div style={{ width: 130 }}><span style={lab}>العملية</span><select value={kind} onChange={(e) => setKind(e.target.value)} style={inp}><option value="credit">شحن (+)</option><option value="debit">تصحيح (−)</option></select></div>}
        </div>
        <span style={lab}>ملاحظة (إيصال، طريقة الدفع…)</span>
        <input value={note} onChange={(e) => setNote(e.target.value.slice(0, 80))} style={inp} />
        {!isSuper && <div style={{ fontSize: 11, color: T.dim, marginTop: 6 }}>حدّك لكل عملية 50,000 دج، ويُخصم كل شحن من رصيدك لدى الإدارة.</div>}
        <button onClick={submit} disabled={!ok} style={{ ...btn(kind === "credit" ? T.ok : T.bad, !ok), width: "100%", marginTop: 14 }}>{busy ? "جارٍ التنفيذ…" : kind === "credit" ? "💰 شحن المحفظة" : "تصحيح بالخصم"}</button>
        {done && <div style={{ marginTop: 10, fontSize: 13, background: T.bg, borderRadius: 10, padding: "10px 12px" }}>{done}</div>}
      </div>

      <div style={card}>
        <div style={{ fontWeight: 800, marginBottom: 10 }}>آخر عمليات الشحن</div>
        {logs.length === 0 && <div style={{ color: T.dim, fontSize: 13 }}>لا توجد عمليات بعد</div>}
        {logs.map((l) => (
          <div key={l.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "8px 0", borderTop: `1px solid ${T.border}`, fontSize: 13 }}>
            <div><b>{l.targetName}</b> <span style={{ color: T.dim }} dir="ltr">{fmtNo(l.walletNo || "")}</span><div style={{ fontSize: 11, color: T.dim }}>{l.adminName} · {toD(l.createdAt)?.toLocaleString("ar-DZ") || ""}{l.reason ? ` · ${l.reason}` : ""}</div></div>
            <div style={{ fontWeight: 900, color: l.action === "wallet_credit" ? T.ok : T.bad }}>{l.action === "wallet_credit" ? "+" : "−"}{(l.amount || 0).toLocaleString()}</div>
          </div>
        ))}
      </div>

      {isSuper && (
        <div style={card}>
          <div style={{ fontWeight: 800, marginBottom: 6 }}>🔧 أرقام المحافظ للحسابات القديمة</div>
          <div style={{ fontSize: 12, color: T.muted, marginBottom: 10 }}>الحسابات الجديدة تأخذ رقماً تلقائياً. اضغط مرة واحدة لإنشاء أرقام لمن سجّل قبل تفعيل المحفظة.</div>
          <button onClick={backfill} style={btn(T.brand)}>إنشاء الأرقام الناقصة</button>
          {bf && <div style={{ marginTop: 10, fontSize: 13 }}>{bf}</div>}
        </div>
      )}
    </div>
  );
}

// ---------- رصيد الأدمن الثانوي لدى الإدارة ----------
function FloatBadge({ db, adminUid }) {
  const [f, setF] = useState(null);
  useEffect(() => { if (!adminUid) return; return onSnapshot(doc(db, "admin_float", adminUid), (s) => setF(s.exists() ? s.data() : { balance: 0, granted: 0, spent: 0 }), () => {}); }, [db, adminUid]);
  if (!f) return null;
  const low = (f.balance || 0) < 5000;
  return (
    <div style={{ ...card, borderColor: low ? T.bad : T.ok, background: (low ? T.bad : T.ok) + "14", padding: "12px 16px" }}>
      <div style={{ fontSize: 12, color: T.muted }}>رصيدك لدى الإدارة (المتاح للشحن)</div>
      <div style={{ fontSize: 24, fontWeight: 900 }}>{(f.balance || 0).toLocaleString()} دج</div>
      <div style={{ fontSize: 11, color: T.dim }}>المستلَم الكلي {(f.granted || 0).toLocaleString()} · المصروف {(f.spent || 0).toLocaleString()}{low ? " · رصيدك منخفض، اطلب زيادة من المدير الرئيسي" : ""}</div>
    </div>
  );
}

// ---------- حفظ الوصولات على هاتف الأدمن ----------
const SAVED_KEY = "bq_saved_rcpt";
const getSaved = () => { try { return new Set(JSON.parse(localStorage.getItem(SAVED_KEY) || "[]")); } catch (e) { return new Set(); } };
const putSaved = (set) => { try { localStorage.setItem(SAVED_KEY, JSON.stringify([...set].slice(-400))); } catch (e) {} };
function downloadImg(dataUrl, name) {
  const a = document.createElement("a"); a.href = dataUrl; a.download = name; a.rel = "noopener"; document.body.appendChild(a); a.click(); a.remove();
}

// ---------- طلبات الشحن: محادثة مع المستخدم + شحن مباشر ----------
export function TopupAdmin({ db, call, isSuper, adminUid, adminName, admins, threads = [] }) {
  const [sel, setSel] = useState(null); // thread
  const [msgs, setMsgs] = useState([]);
  const [text, setText] = useState("");
  const [img, setImg] = useState("");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState("");
  const [auto, setAuto] = useState(() => { try { return localStorage.getItem("bq_autosave") !== "0"; } catch (e) { return true; } });
  const [saved, setSaved] = useState(getSaved);
  const idem = useRef(uuid());
  const fileRef = useRef(null);
  const autoDone = useRef(new Set());

  const [showAll, setShowAll] = useState(false);
  const [showHist, setShowHist] = useState(false);
  const shown = threads.filter((t) => showAll || t.status !== "closed" || (t.unreadAdmin || 0) > 0 || t.needsAttention);
  const wname = (c) => { const w = WILAYAS.find((z) => z.c === c); return w ? `${w.c} ${w.n}` : "بدون ولاية"; };
  useEffect(() => {
    if (!sel) { setMsgs([]); return; }
    idem.current = uuid(); setOut(""); setAmount("");
    const u = onSnapshot(query(collection(db, "topup_chats", sel.id, "msgs"), orderBy("createdAt", "desc"), limit(60)),
      (s) => { setMsgs(s.docs.map((d) => ({ id: d.id, ...d.data() })).reverse()); call("topupRead")({ uid: sel.id }).catch(() => {}); }, () => {});
    return u;
  }, [db, sel?.id]); // eslint-disable-line

  const fname = (m) => `وصل_${(sel?.name || "user").replace(/\s+/g, "_")}_${(toD(m.createdAt) || new Date()).toISOString().slice(0, 16).replace(/[:T]/g, "-")}.jpg`;
  const saveOne = (m) => { downloadImg(m.img, fname(m)); const n = getSaved(); n.add(m.id); putSaved(n); setSaved(n); };
  const receipts = msgs.filter((m) => m.from === "user" && m.img);
  const unsaved = receipts.filter((m) => !saved.has(m.id));

  // حفظ تلقائي لأحدث وصل جديد (خلال 3 أيام) — المتصفح قد يطلب إذناً أول مرة
  useEffect(() => {
    if (!auto || !sel) return;
    const fresh = unsaved.filter((m) => !autoDone.current.has(m.id) && (Date.now() - (toD(m.createdAt)?.getTime() || 0)) < 3 * 86400000);
    if (!fresh.length) return;
    const m = fresh[fresh.length - 1];
    fresh.forEach((x) => autoDone.current.add(x.id));
    saveOne(m);
  }, [msgs, auto]); // eslint-disable-line
  const toggleAuto = () => { const v = !auto; setAuto(v); try { localStorage.setItem("bq_autosave", v ? "1" : "0"); } catch (e) {} };

  const pick = async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (!f) return; try { setImg(await rcptToB64(f)); } catch (x) { setOut("❌ " + x.message); } };
  const reply = async () => {
    if (busy || !sel || (!text.trim() && !img)) return; setBusy(true);
    try { await call("topupAdminSend")({ uid: sel.id, text: text.trim(), imageB64: img || undefined }); setText(""); setImg(""); }
    catch (e) { setOut("❌ " + (e.message || "تعذر الإرسال")); }
    setBusy(false);
  };
  const amt = Number(amount);
  const topup = async () => {
    if (!sel || !Number.isInteger(amt) || amt < 1 || busy) return;
    if (unsaved.length && !window.confirm(`⚠️ يوجد ${unsaved.length} وصل لم يُحفظ على هاتفك بعد.\nاحفظه أولاً للمحاسبة لاحقاً.\n\nهل تريد المتابعة بدون حفظ؟`)) return;
    if (!window.confirm(`شحن ${amt.toLocaleString()} دج\nالاسم: ${sel.name}\nالمحفظة: ${fmtNo(sel.walletNo)}\n\nتأكيد؟`)) return;
    setBusy(true); setOut("");
    try {
      const r = await call("adminWalletTopUp")({ no: normNo(sel.walletNo), amount: amt, note: "شحن عبر وصل", kind: "credit", idem: idem.current, chat: true });
      setOut(`✅ تم شحن ${r.data.amount.toLocaleString()} دج — ${r.data.name}` + (r.data.floatLeft != null ? ` — بقي في رصيدك ${r.data.floatLeft.toLocaleString()} دج` : ""));
      idem.current = uuid(); setAmount("");
    } catch (e) { setOut("❌ " + (e.message || "فشلت العملية")); }
    setBusy(false);
  };

  return (
    <div style={{ fontFamily: FONT, color: T.text, maxWidth: 820 }}>
      <div style={{ fontSize: 22, fontWeight: 800, marginBottom: 14 }}>🧾 طلبات الشحن</div>
      {!isSuper && <FloatBadge db={db} adminUid={adminUid} />}
      {isSuper && <TopupInfoEditor db={db} />}
      {isSuper && <SupportInfoEditor db={db} />}
      {isSuper && <FloatPanel db={db} call={call} admins={admins || []} />}

      {!sel && (
        <div style={card}>
          <div style={{ fontWeight: 800, marginBottom: 8 }}>المحادثات {!isSuper && <span style={{ fontWeight: 400, fontSize: 12, color: T.dim }}>(ولاياتك فقط)</span>}</div>
          {shown.length === 0 && <div style={{ color: T.dim, fontSize: 13 }}>لا توجد طلبات شحن حديثة ✅</div>}
          {shown.map((t) => (
            <div key={t.id} onClick={() => setSel(t)} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "10px 0", borderTop: `1px solid ${T.border}`, cursor: "pointer" }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 800 }}>{t.needsAttention ? "⚠️ " : t.status === "closed" ? "✅ " : ""}{t.name || "مستخدم"} <span style={{ color: T.dim, fontWeight: 400, fontSize: 12 }} dir="ltr">{t.phone}</span> <span style={{ fontSize: 11, background: T.border, borderRadius: 6, padding: "1px 6px" }}>📍 {wname(t.wilaya)}</span></div>
                <div style={{ fontSize: 12, color: T.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.lastFrom === "admin" ? "أنت: " : ""}{t.lastText}</div>
              </div>
              <div style={{ textAlign: "end", flexShrink: 0 }}>
                {t.unreadAdmin > 0 && <span style={{ background: T.bad, color: "#fff", borderRadius: 99, padding: "2px 9px", fontSize: 12, fontWeight: 800 }}>{t.unreadAdmin}</span>}
                <div style={{ fontSize: 10, color: T.dim }}>{toD(t.lastAt)?.toLocaleString("ar-DZ") || ""}</div>
              </div>
            </div>
          ))}
          <button onClick={() => setShowAll((v) => !v)} style={{ ...btn(T.border), padding: "8px 14px", marginTop: 10, fontSize: 12 }}>{showAll ? "إخفاء العمليات المكتملة" : "🗂️ عرض سجل العمليات السابقة"}</button>
        </div>
      )}

      {sel && (
        <div style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 8 }}>
            <button onClick={() => setSel(null)} style={{ ...btn(T.border), padding: "8px 14px" }}>← رجوع</button>
            <div style={{ textAlign: "end" }}>
              <div style={{ fontWeight: 900 }}>{sel.name}</div>
              <div style={{ fontSize: 12, color: T.dim }} dir="ltr">{sel.phone} · {fmtNo(sel.walletNo)}</div>
              <div style={{ fontSize: 12, color: T.muted }}>📍 {wname(sel.wilaya)}</div>
            </div>
          </div>
          {msgs.some((m) => m.archived) && <button onClick={() => setShowHist((v) => !v)} style={{ ...btn(T.border), padding: "6px 12px", fontSize: 12, marginBottom: 8 }}>{showHist ? "إخفاء السجل السابق" : "🗂️ عرض السجل السابق (نصوص فقط، الصور مُسحت)"}</button>}
          <label style={{ fontSize: 12, color: T.muted, display: "flex", gap: 6, alignItems: "center", marginBottom: 8 }}>
            <input type="checkbox" checked={auto} onChange={toggleAuto} /> حفظ صورة الوصل تلقائياً على هاتفي عند وصولها
          </label>
          {unsaved.length > 0 && (
            <div style={{ background: T.bad + "18", border: `1px solid ${T.bad}`, borderRadius: 12, padding: "9px 12px", marginBottom: 8, fontSize: 13 }}>
              ⚠️ {unsaved.length} وصل لم يُحفظ على هاتفك — احفظه قبل الشحن للمحاسبة لاحقاً.
              <button onClick={() => unsaved.forEach((m, i) => setTimeout(() => saveOne(m), i * 700))} style={{ ...btn(T.bad), padding: "6px 12px", marginInlineStart: 8, fontSize: 12 }}>💾 حفظ الكل</button>
            </div>
          )}
          <div style={{ maxHeight: 360, overflowY: "auto", background: T.bg, borderRadius: 12, padding: 10 }}>
            {msgs.filter((m) => showHist || m.archived !== true).map((m) => {
              const user = m.from === "user", sys = m.from === "system";
              return (
                <div key={m.id} style={{ display: "flex", justifyContent: sys ? "center" : user ? "flex-end" : "flex-start", marginBottom: 8 }}>
                  <div style={{ maxWidth: "80%", background: sys ? T.ok + "22" : user ? T.panel : T.brand, color: sys || user ? T.text : "#fff", border: `1px solid ${T.border}`, borderRadius: 12, padding: "8px 10px", fontSize: 14, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                    {m.img && (
                      <div style={{ marginBottom: m.text ? 6 : 0 }}>
                        <img src={m.img} alt="" style={{ width: "100%", borderRadius: 8, display: "block" }} />
                        {user && <button onClick={() => saveOne(m)} style={{ ...btn(saved.has(m.id) ? T.ok : T.brand), padding: "5px 10px", fontSize: 12, marginTop: 6 }}>{saved.has(m.id) ? "✓ محفوظ — حفظ مرة أخرى" : "💾 حفظ الوصل"}</button>}
                      </div>
                    )}
                    {m.text}
                    <div style={{ fontSize: 9, opacity: .6, marginTop: 3 }}>{toD(m.createdAt)?.toLocaleString("ar-DZ") || ""}</div>
                  </div>
                </div>
              );
            })}
          </div>
          {img && <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 8 }}><img src={img} alt="" style={{ height: 50, borderRadius: 8 }} /><button onClick={() => setImg("")} style={{ ...btn(T.border), padding: "4px 10px" }}>✕</button></div>}
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <input ref={fileRef} type="file" accept="image/*" onChange={pick} style={{ display: "none" }} />
            <button onClick={() => fileRef.current?.click()} style={{ ...btn(T.border), padding: "10px 12px" }}>📷</button>
            <input value={text} onChange={(e) => setText(e.target.value.slice(0, 600))} onKeyDown={(e) => { if (e.key === "Enter") reply(); }} placeholder="اكتب رداً للمستخدم…" style={{ ...inp, flex: 1 }} />
            <button onClick={reply} disabled={busy || (!text.trim() && !img)} style={btn(T.brand, busy || (!text.trim() && !img))}>إرسال</button>
          </div>

          <div style={{ marginTop: 14, paddingTop: 12, borderTop: `1px solid ${T.border}` }}>
            <div style={{ fontWeight: 800, marginBottom: 6 }}>💰 شحن حساب {sel.name}</div>
            <div style={{ display: "flex", gap: 8 }}>
              <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, "").slice(0, 7))} inputMode="numeric" placeholder="المبلغ (دج)" style={{ ...inp, direction: "ltr", textAlign: "center", fontWeight: 800 }} />
              <button onClick={topup} disabled={busy || !(amt >= 1)} style={btn(T.ok, busy || !(amt >= 1))}>شحن</button>
            </div>
            {!isSuper && <div style={{ fontSize: 11, color: T.dim, marginTop: 6 }}>يُخصم المبلغ من رصيدك لدى الإدارة.</div>}
            {out && <div style={{ marginTop: 8, fontSize: 13, background: T.bg, borderRadius: 10, padding: "9px 12px" }}>{out}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- تفعيل إشعارات الهاتف للأدمن (طلبات شحن، توثيق، طوارئ، أعطال) ----------
export function AdminPush({ call }) {
  const [st, setSt] = useState(typeof Notification === "undefined" ? "na" : Notification.permission);
  const [msg, setMsg] = useState("");
  const reg = async () => {
    try { const tok = await requestNotificationPermission(); if (tok) { await call("adminRegisterToken")({ token: tok }); setSt("granted"); setMsg(""); } else setSt(typeof Notification === "undefined" ? "na" : Notification.permission); }
    catch (e) { setMsg(e.message || "تعذر التفعيل"); }
  };
  useEffect(() => { if (st === "granted") reg(); }, []); // eslint-disable-line
  if (st === "granted" || st === "na") return null;
  return (
    <div style={{ background: T.brand + "22", border: `1px solid ${T.brand}`, borderRadius: 12, padding: "10px 14px", marginBottom: 14, fontFamily: FONT, color: T.text, fontSize: 13, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      <span style={{ flex: 1 }}>🔔 فعّل إشعارات الهاتف لتصلك طلبات الشحن والتوثيق والطوارئ حتى والتطبيق مغلق.</span>
      <button onClick={reg} style={{ ...btn(T.brand), padding: "8px 14px", fontSize: 13 }}>تفعيل</button>
      {st === "denied" && <span style={{ fontSize: 11, color: T.bad }}>الإشعارات محظورة في إعدادات المتصفح لهذا الموقع.</span>}
      {msg && <span style={{ fontSize: 11, color: T.bad }}>{msg}</span>}
    </div>
  );
}

// ---------- (المدير الرئيسي) الدعم وتنبيه الأعطال ----------
function SupportInfoEditor({ db }) {
  const [wa, setWa] = useState(""); const [hours, setHours] = useState(""); const [thr, setThr] = useState(""); const [m, setM] = useState("");
  useEffect(() => {
    const a = onSnapshot(doc(db, "settings", "support"), (s) => { const d = s.exists() ? s.data() : {}; setWa(d.whatsapp || ""); setHours(d.hours || ""); }, () => {});
    const b = onSnapshot(doc(db, "settings", "alerts"), (s) => setThr(s.exists() && s.data().errors10m ? String(s.data().errors10m) : ""), () => {});
    return () => { a(); b(); };
  }, [db]);
  const save = async () => {
    try {
      await setDoc(doc(db, "settings", "support"), { whatsapp: wa.replace(/[^\d]/g, "").slice(0, 15), hours: hours.slice(0, 60), updatedAt: serverTimestamp() }, { merge: true });
      await setDoc(doc(db, "settings", "alerts"), { errors10m: Math.max(5, Number(thr) || 20), updatedAt: serverTimestamp() }, { merge: true });
      setM("✅ تم الحفظ");
    } catch (e) { setM("❌ " + (e.message || "خطأ")); }
  };
  return (
    <div style={card}>
      <div style={{ fontWeight: 800, marginBottom: 6 }}>🛟 الدعم وتنبيهات الأعطال</div>
      <span style={lab}>رقم واتساب الإدارة (بالصيغة الدولية بدون +، مثل 213555123456)</span>
      <input value={wa} onChange={(e) => setWa(e.target.value)} inputMode="numeric" style={{ ...inp, direction: "ltr" }} placeholder="213XXXXXXXXX" />
      <span style={lab}>ساعات العمل (اختياري)</span>
      <input value={hours} onChange={(e) => setHours(e.target.value)} style={inp} placeholder="يومياً 8:00 - 22:00" />
      <span style={lab}>حدّ تنبيه الأعطال: عدد أخطاء التطبيق خلال 10 دقائق (الافتراضي 20)</span>
      <input value={thr} onChange={(e) => setThr(e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" style={{ ...inp, direction: "ltr" }} placeholder="20" />
      <button onClick={save} style={{ ...btn(T.brand), marginTop: 10 }}>حفظ</button> <span style={{ fontSize: 12, marginInlineStart: 8 }}>{m}</span>
    </div>
  );
}

// ---------- (المدير الرئيسي) بيانات الدفع التي تظهر للمستخدمين ----------
function TopupInfoEditor({ db }) {
  const [v, setV] = useState(""); const [m, setM] = useState("");
  useEffect(() => onSnapshot(doc(db, "settings", "topupInfo"), (s) => setV(s.exists() ? String(s.data().text || "") : ""), () => {}), [db]);
  const save = async () => { try { await setDoc(doc(db, "settings", "topupInfo"), { text: v.slice(0, 600), updatedAt: serverTimestamp() }, { merge: true }); setM("✅ تم الحفظ"); } catch (e) { setM("❌ " + (e.message || "خطأ")); } };
  return (
    <div style={card}>
      <div style={{ fontWeight: 800, marginBottom: 6 }}>🏦 بيانات الدفع (تظهر للمستخدمين في شاشة الشحن)</div>
      <textarea value={v} onChange={(e) => setV(e.target.value)} rows={4} placeholder={"بريدي موب RIP: 00799999xxxxxxxxxx\nالاسم: ..."} style={{ ...inp, resize: "vertical" }} />
      <button onClick={save} style={{ ...btn(T.brand), marginTop: 8 }}>حفظ</button> <span style={{ fontSize: 12, marginInlineStart: 8 }}>{m}</span>
    </div>
  );
}

// ---------- (المدير الرئيسي) أرصدة الأدمنات الثانويين ----------
function FloatPanel({ db, call, admins }) {
  const [fl, setFl] = useState({});
  const [val, setVal] = useState({});
  const [msg, setMsg] = useState("");
  useEffect(() => onSnapshot(collection(db, "admin_float"), (s) => { const m = {}; s.docs.forEach((d) => { m[d.id] = d.data(); }); setFl(m); }, () => {}), [db]);
  const go = async (a, sign) => {
    const n = Number(val[a.id]); if (!Number.isInteger(n) || n < 1) return;
    if (!window.confirm(`${sign > 0 ? "منح" : "سحب"} ${n.toLocaleString()} دج ${sign > 0 ? "إلى" : "من"} ${a.name}؟`)) return;
    try { const r = await call("adminFloatGrant")({ adminUid: "admin_" + a.id, delta: sign * n, idem: uuid() }); setMsg(`✅ ${a.name}: الرصيد الآن ${r.data.balance.toLocaleString()} دج`); setVal((x) => ({ ...x, [a.id]: "" })); }
    catch (e) { setMsg("❌ " + (e.message || "خطأ")); }
  };
  const list = admins.filter((a) => a.approved);
  return (
    <div style={card}>
      <div style={{ fontWeight: 800, marginBottom: 4 }}>👥 أرصدة الأدمنات الثانويين</div>
      <div style={{ fontSize: 12, color: T.muted, marginBottom: 8 }}>كل شحن ينفّذه أدمن ثانوي يُخصم من رصيده هنا. أنت (المدير الرئيسي) بلا حدّ. «المصروف» هو ما يجب أن يحاسبك عليه.</div>
      {list.length === 0 && <div style={{ color: T.dim, fontSize: 13 }}>لا يوجد أدمنات ثانويون مقبولون</div>}
      {list.map((a) => {
        const f = fl["admin_" + a.id] || {};
        return (
          <div key={a.id} style={{ padding: "10px 0", borderTop: `1px solid ${T.border}` }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <b>{a.name}</b>
              <span style={{ fontWeight: 900 }}>{(f.balance || 0).toLocaleString()} دج</span>
            </div>
            <div style={{ fontSize: 11, color: T.dim }}>المستلَم {(f.granted || 0).toLocaleString()} · المصروف {(f.spent || 0).toLocaleString()}</div>
            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
              <input value={val[a.id] || ""} onChange={(e) => setVal((x) => ({ ...x, [a.id]: e.target.value.replace(/\D/g, "").slice(0, 7) }))} inputMode="numeric" placeholder="المبلغ" style={{ ...inp, direction: "ltr", textAlign: "center", padding: "8px 10px" }} />
              <button onClick={() => go(a, 1)} style={{ ...btn(T.ok), padding: "8px 14px" }}>منح</button>
              <button onClick={() => go(a, -1)} style={{ ...btn(T.bad), padding: "8px 14px" }}>سحب</button>
            </div>
          </div>
        );
      })}
      {msg && <div style={{ marginTop: 8, fontSize: 13 }}>{msg}</div>}
    </div>
  );
}

// ---------- ضغط صورة إلى base64 صغيرة (≤ ~100KB) ----------
const imgToB64 = (file) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = (e) => {
    const im = new Image();
    im.onload = () => {
      for (const [w0, q] of [[720, 0.78], [600, 0.7], [480, 0.65], [380, 0.6]]) {
        const c = document.createElement("canvas"); let { width: w, height: h } = im; if (w > w0) { h = (h * w0) / w; w = w0; }
        c.width = w; c.height = h; c.getContext("2d").drawImage(im, 0, 0, w, h);
        const out = c.toDataURL("image/jpeg", q); if (out.length <= 110000) return res(out);
      }
      rej(new Error("الصورة كبيرة جداً"));
    };
    im.onerror = rej; im.src = e.target.result;
  };
  r.onerror = rej; r.readAsDataURL(file);
});

export function BroadcastAdmin({ db, call, isSuper }) {
  const [aud, setAud] = useState("all");
  const [entries, setEntries] = useState("");
  const [groups, setGroups] = useState([]);
  const [gName, setGName] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [video, setVideo] = useState("");
  const [img, setImg] = useState("");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState("");
  const [jobs, setJobs] = useState([]);

  useEffect(() => onSnapshot(query(collection(db, "broadcast_groups"), limit(50)), (s) => setGroups(s.docs.map((d) => ({ id: d.id, ...d.data() }))), () => {}), [db]);
  useEffect(() => onSnapshot(query(collection(db, "broadcast_jobs"), orderBy("createdAt", "desc"), limit(8)), (s) => setJobs(s.docs.map((d) => ({ id: d.id, ...d.data() }))), () => {}), [db]);

  if (!isSuper) return <div style={{ color: T.muted, fontFamily: FONT }}>الإشعارات الجماعية للمدير الرئيسي فقط.</div>;

  const list = entries.split(/[\s,;،\n]+/).map((x) => x.trim()).filter(Boolean);
  const pickImg = async (e) => { const f = e.target.files?.[0]; if (!f) return; try { setImg(await imgToB64(f)); setRes(""); } catch (er) { setRes("❌ " + (er.message || "تعذرت معالجة الصورة")); } };
  const saveGroup = async () => { if (!gName.trim() || !list.length) return; await addDoc(collection(db, "broadcast_groups"), { name: gName.trim().slice(0, 40), entries: list.slice(0, 500), createdAt: serverTimestamp() }); setGName(""); };
  const target = aud === "all" ? "كل المستخدمين (ركاب وسائقين)" : aud === "passengers" ? "كل الركاب" : aud === "drivers" ? "كل السائقين" : `${list.length} مستخدم محدد`;
  const can = !busy && (title.trim() || body.trim()) && (aud !== "list" || list.length > 0);

  const send = async () => {
    if (!window.confirm(`سيُرسل إلى: ${target}\n\nالعنوان: ${title || "—"}\n\nهل أنت متأكد؟ لا يمكن التراجع.`)) return;
    setBusy(true); setRes("");
    try {
      const r = await call("adminBroadcast")({ audience: aud, entries: aud === "list" ? list : undefined, title, body, videoUrl: video.trim() || undefined, imageB64: img || undefined });
      setRes(`✅ بدأ الإرسال${r.data.targeted != null ? ` إلى ${r.data.targeted} حساب` : ""}.${r.data.unresolved?.length ? ` لم يُعثر على: ${r.data.unresolved.slice(0, 8).join("، ")}` : ""}`);
      setTitle(""); setBody(""); setVideo(""); setImg("");
    } catch (e) { setRes("❌ " + (e.message || "فشل الإرسال")); }
    setBusy(false);
  };
  const stLbl = { queued: "في الانتظار", sending: "جارٍ الإرسال", done: "اكتمل", partial: "جزئي", error: "خطأ" };

  return (
    <div style={{ fontFamily: FONT, color: T.text, maxWidth: 720 }}>
      <div style={{ fontSize: 22, fontWeight: 800, marginBottom: 14 }}>🔔 إرسال إشعارات للمستخدمين</div>
      <div style={card}>
        <span style={lab}>إلى من؟</span>
        <select value={aud} onChange={(e) => setAud(e.target.value)} style={inp}>
          <option value="all">كل المستخدمين (ركاب وسائقين)</option>
          <option value="passengers">كل الركاب</option>
          <option value="drivers">كل السائقين</option>
          <option value="list">مستخدمون محددون / مجموعة</option>
        </select>
        {aud === "list" && (<>
          <span style={lab}>أرقام الهواتف أو أرقام المحافظ (واحد في كل سطر أو مفصولة بفاصلة، حتى 500)</span>
          <textarea value={entries} onChange={(e) => setEntries(e.target.value)} rows={4} dir="ltr" style={{ ...inp, resize: "vertical" }} placeholder={"0551234567\nBQ7K-3M9P-X2C4"} />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8, alignItems: "center" }}>
            {groups.map((g) => (
              <span key={g.id} style={{ background: T.bg, border: `1px solid ${T.border}`, borderRadius: 10, padding: "5px 10px", fontSize: 12, display: "inline-flex", gap: 8 }}>
                <span onClick={() => setEntries((g.entries || []).join("\n"))} style={{ cursor: "pointer" }}>👥 {g.name} ({(g.entries || []).length})</span>
                <span onClick={() => window.confirm("حذف المجموعة؟") && deleteDoc(doc(db, "broadcast_groups", g.id))} style={{ cursor: "pointer", color: T.bad }}>✕</span>
              </span>
            ))}
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <input value={gName} onChange={(e) => setGName(e.target.value)} placeholder="اسم مجموعة لحفظ هذه القائمة" style={{ ...inp, flex: 1 }} />
            <button onClick={saveGroup} disabled={!gName.trim() || !list.length} style={btn(T.info, !gName.trim() || !list.length)}>حفظ</button>
          </div>
        </>)}

        <span style={lab}>العنوان</span>
        <input value={title} onChange={(e) => setTitle(e.target.value.slice(0, 80))} placeholder="🌙 عيد مبارك سعيد" style={inp} />
        <span style={lab}>النص</span>
        <textarea value={body} onChange={(e) => setBody(e.target.value.slice(0, 500))} rows={4} placeholder="تتقدّم إدارة البراق بأجمل التهاني…" style={{ ...inp, resize: "vertical" }} />
        <span style={lab}>صورة (اختياري — تظهر داخل التطبيق)</span>
        <input type="file" accept="image/*" onChange={pickImg} style={{ ...inp, padding: 9 }} />
        {img && <div style={{ marginTop: 8, position: "relative", display: "inline-block" }}><img src={img} alt="" style={{ maxWidth: 220, borderRadius: 12, display: "block" }} /><span onClick={() => setImg("")} style={{ position: "absolute", top: 6, left: 6, background: "#000a", color: "#fff", borderRadius: 8, padding: "2px 8px", cursor: "pointer", fontSize: 12 }}>✕</span></div>}
        <span style={lab}>فيديو قصير (اختياري): رابط يوتيوب أو ملف mp4 يبدأ بـ https</span>
        <input value={video} onChange={(e) => setVideo(e.target.value)} dir="ltr" placeholder="https://youtu.be/..." style={inp} />
        <div style={{ fontSize: 11, color: T.dim, marginTop: 8 }}>الإشعار الخارجي (على شاشة الهاتف) نص فقط؛ الصورة والفيديو يظهران عند فتح التطبيق. المحتوى يجب أن يوافق الضوابط الإسلامية ولا يسيء لأحد.</div>
        <button onClick={send} disabled={!can} style={{ ...btn(T.brand, !can), width: "100%", marginTop: 14 }}>{busy ? "جارٍ الإرسال…" : `📤 إرسال إلى: ${target}`}</button>
        {res && <div style={{ marginTop: 10, fontSize: 13, background: T.bg, borderRadius: 10, padding: "10px 12px" }}>{res}</div>}
      </div>

      <div style={card}>
        <div style={{ fontWeight: 800, marginBottom: 10 }}>آخر الإرسالات</div>
        {jobs.length === 0 && <div style={{ color: T.dim, fontSize: 13 }}>لا توجد إرسالات بعد</div>}
        {jobs.map((j) => (
          <div key={j.id} style={{ padding: "8px 0", borderTop: `1px solid ${T.border}`, fontSize: 13 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}><b>{j.title || "—"}</b><span style={{ color: j.status === "done" ? T.ok : j.status === "error" ? T.bad : T.warn }}>{stLbl[j.status] || j.status}</span></div>
            <div style={{ fontSize: 11, color: T.dim }}>{{ all: "الكل", passengers: "الركاب", drivers: "السائقون", list: "قائمة" }[j.audience]} · وصل {j.sent || 0} · تعذّر {j.failed || 0} · {toD(j.createdAt)?.toLocaleString("ar-DZ") || ""}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ===== «ملف المستخدم»: اطلاع منضبط (أقل صلاحية + سجل لكل اطلاع) =====
const VSTAT = { none: "لم يُرسل التوثيق", pending: "قيد المراجعة", approved: "موثَّق ✅", rejected: "مرفوض" };
export function UserProfileAdmin({ call, isSuper, db }) {
  const [q, setQ] = useState("");
  const [reason, setReason] = useState("");
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState([]);
  useEffect(() => {
    if (!isSuper || !db) return;
    return onSnapshot(query(collection(db, "admin_views"), orderBy("at", "desc"), limit(30)), (s) => setLog(s.docs.map((d) => ({ id: d.id, ...d.data() }))), () => {});
  }, [isSuper, db]);
  const run = async (extra = {}) => {
    setBusy(true); setErr("");
    try {
      const r = await call("adminUserView")({ q: q.trim(), reason: reason.trim(), ...extra });
      setData(r.data || r);
    } catch (e) { setData(null); setErr(e.message || "تعذّر الجلب"); }
    setBusy(false);
  };
  const needReason = () => { if (reason.trim().length < 5) { setErr("اكتب سبب الاطلاع أولاً (5 أحرف على الأقل) — يُسجَّل باسمك"); return true; } return false; };
  const row = (k, v) => v !== "" && v != null && (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: `1px solid ${T.border}`, fontSize: 13 }}>
      <span style={{ color: T.muted }}>{k}</span><span style={{ color: T.text, fontWeight: 700, direction: "ltr" }}>{v}</span>
    </div>
  );
  return (
    <div style={{ fontFamily: FONT, direction: "rtl" }}>
      <div style={card}>
        <div style={{ fontWeight: 900, fontSize: 16, color: T.text, marginBottom: 6 }}>👤 ملف المستخدم</div>
        <div style={{ fontSize: 12, color: T.muted, lineHeight: 1.8, marginBottom: 10 }}>
          ابحث برقم الهاتف أو رقم المحفظة. الهاتف مخفي افتراضياً، والموقع لا يظهر إلا للسائق المتصل أو أثناء رحلة نشطة أو بلاغ طوارئ. كل اطلاع يُسجَّل باسمك. {!isSuper && "تقتصر نتائجك على الولايات المسؤول عنها."}
        </div>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="0555123456 أو BQXX-XXXX-XXXX" style={{ ...inp, direction: "ltr", textAlign: "left" }} />
        <label style={lab}>سبب الاطلاع (مطلوب لكشف الهاتف أو الموقع)</label>
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="مثال: شكوى رقم 123 / طلب دعم" style={inp} />
        <button disabled={busy || !q.trim()} onClick={() => run()} style={{ ...btn(T.brand, busy || !q.trim()), marginTop: 12, width: "100%" }}>{busy ? "..." : "🔎 بحث"}</button>
        {err && <div style={{ color: T.bad, fontSize: 12, marginTop: 10 }}>{err}</div>}
      </div>
      {data && (
        <div style={card}>
          <div style={{ fontWeight: 900, fontSize: 16, color: T.text, marginBottom: 8 }}>{data.name}</div>
          {row("الهاتف", data.phone)}
          {row("الولاية", data.wilaya)}
          {row("حساب راكب", data.hasPassenger ? "✅" : "—")}
          {row("حساب سائق", data.hasDriver ? VSTAT[data.verificationStatus] || "" : "—")}
          {row("الحالة", data.blocked ? "🚫 محظور" : "نشط")}
          {data.driver && row("السيارة", `${data.driver.car} ${data.driver.plate}`)}
          {data.driver && row("تقييم السائق", `${(data.driver.rating || 0).toFixed?.(1) ?? data.driver.rating} · ${data.driver.totalRides} رحلة`)}
          {data.passenger && row("رحلات كراكب", data.passenger.totalRides)}
          {data.wallet && row("المحفظة", data.wallet.no)}
          {data.wallet && row("الرصيد", `${Math.round(data.wallet.balance).toLocaleString("en-US")} دج`)}
          {data.trip && row("الرحلة الحالية", `${data.trip.from} ← ${data.trip.to}`)}
          <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
            {!data.phoneRevealed && <button onClick={() => { if (!needReason()) run({ reveal: true }); }} style={{ ...btn(T.warn, busy), flex: 1 }}>📞 كشف الهاتف</button>}
            <button onClick={() => { if (!needReason()) run({ location: true, reveal: data.phoneRevealed }); }} style={{ ...btn(T.info, busy), flex: 1 }}>📍 الموقع (للحالات المسموحة)</button>
          </div>
          {data.location && (
            <a href={`https://www.google.com/maps?q=${data.location.lat},${data.location.lng}`} target="_blank" rel="noreferrer" style={{ display: "block", marginTop: 12, color: T.info, fontWeight: 800, fontSize: 13 }}>
              🗺️ فتح الموقع على الخريطة ({data.location.who === "driver" ? "سائق متصل" : data.location.who === "sos" ? "بلاغ طوارئ" : "رحلة نشطة"})
            </a>
          )}
          {data.locationNote && <div style={{ color: T.warn, fontSize: 12, marginTop: 10, lineHeight: 1.7 }}>{data.locationNote}</div>}
        </div>
      )}
      {isSuper && (
        <div style={card}>
          <div style={{ fontWeight: 800, color: T.text, marginBottom: 8 }}>🧾 سجل الاطلاع (آخر 30)</div>
          {log.length === 0 && <div style={{ color: T.dim, fontSize: 12 }}>لا توجد عمليات بعد</div>}
          {log.map((l) => (
            <div key={l.id} style={{ padding: "8px 0", borderBottom: `1px solid ${T.border}`, fontSize: 12, color: T.muted, lineHeight: 1.7 }}>
              <b style={{ color: T.text }}>{l.adminName}</b> ← {l.targetName}
              {l.phoneRevealed ? " · 📞 هاتف" : ""}{l.locationShown ? ` · 📍 ${l.locationShown}` : l.locationRequested ? " · 📍 مرفوض" : ""}
              {l.reason ? ` — ${l.reason}` : ""}
              <div style={{ color: T.dim }}>{toD(l.at)?.toLocaleString("ar-DZ") || ""}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
