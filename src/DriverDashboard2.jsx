import { useState, useEffect, useRef } from "react";
import { doc, onSnapshot, updateDoc, setDoc, getDoc, deleteDoc, serverTimestamp, collection, query, where, addDoc, orderBy, getDocs, limit, increment } from "firebase/firestore";
import { GoogleMap, useJsApiLoader, Marker, DirectionsRenderer } from "@react-google-maps/api";
import { db, requestNotificationPermission, onForegroundMessage } from "./firebase";
import { Collapsible, SupportItems } from "./Support";
import { useSingleSession, KickedScreen } from "./DeviceGuard";
import { unlockSound, playAlert, playPing } from "./Sound";
import { getFunctions, httpsCallable } from "./CallWrap";
import { ShareButton, TierProgress } from "./ReferralShare";
import { Avatar } from "./ProfilePhoto";
import { RideCodeGate, TagPicker } from "./TripKit";
import { DC as C } from "./Theme";
import * as LegalMod from "./Legal";
const LegalLinks = (p) => (LegalMod.LegalLinks ? <LegalMod.LegalLinks {...p} /> : null);
import { useRegions, isEnabled, codeOfLabel } from "./Wilayas";
import { DriverSharedHub } from "./SharedTrips";
import { MoneyWallet } from "./Wallet";
import { DriverOfferBox, FounderBadge, BottomNav } from "./Offers";
import { useChatAlert, ChatBadge, ChatToast, PhoneButton } from "./ChatNotify";
import { useAccountBlock, AccountBlockedScreen } from "./AccountGuard";
import { EarningsPro, MissionsScreen, DemandMap } from "./DriverFinance";
import { setDL, dl, dir, tt, dv, arrow, loc, MAPS_LANG } from "./DriverI18n";

const cloudFunctions = getFunctions(undefined, "europe-west1");

const LIBRARIES = ["places"];
const generateSessionId = () => `${Date.now()}-${Math.random().toString(36).substr(2,9)}`;
const SESSION_KEY = "taxidz_session_id";



const PRICING={ perKm:30, base:40, min:100, perMin:0, surge:1, trafficK:1, trafficMax:1.5, trafficWilayas:[], dispatchRadiusKm:8, mult:{ economy:1, comfort:1.4, xl:1.8 } };
const pricingListeners=new Set();
try{ onSnapshot(doc(db,"settings","pricing"),snap=>{ if(!snap.exists())return; const d=snap.data();
  if(d.perKm>0)PRICING.perKm=d.perKm; if(d.base>=0)PRICING.base=d.base; if(d.min>0)PRICING.min=d.min; if(d.perMin>=0)PRICING.perMin=d.perMin; if(d.surge>=1)PRICING.surge=d.surge; if(d.trafficK>=0)PRICING.trafficK=d.trafficK; if(d.trafficMax>=1)PRICING.trafficMax=d.trafficMax; PRICING.trafficWilayas=Array.isArray(d.trafficWilayas)?d.trafficWilayas.map(String):[]; if(d.dispatchRadiusKm>0)PRICING.dispatchRadiusKm=Number(d.dispatchRadiusKm); if(d.mult)PRICING.mult={...PRICING.mult,...d.mult};
  pricingListeners.forEach(f=>f()); },()=>{}); }catch(e){}
const usePricing=()=>{ const [,setV]=useState(0); useEffect(()=>{ const f=()=>setV(v=>v+1); pricingListeners.add(f); return ()=>pricingListeners.delete(f); },[]); };
const autoSurge=(r)=>{ const k=PRICING.trafficK,mx=PRICING.trafficMax; if(!(r>1.2)||!(mx>1)) return 1; return Math.min(mx,1+(r-1.2)*k); };
const calcPrice=(km,rideType,minutes=0,ratio=1)=>{ if(!km||km<=0) return PRICING.min; const p=Math.round((PRICING.base+km*PRICING.perKm+(minutes||0)*(PRICING.perMin||0))*(PRICING.mult[rideType]||1)*(PRICING.surge||1)*autoSurge(ratio)/10)*10; return km<2?Math.max(p,PRICING.min):p; };
const getDistKm=(lat1,lng1,lat2,lng2)=>{ const R=6371,dLat=(lat2-lat1)*Math.PI/180,dLng=(lng2-lng1)*Math.PI/180,a=Math.sin(dLat/2)**2+Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLng/2)**2; return R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a)); };
// نطاق وصول الطلب: يبدأ بالنطاق الأساسي ثم يتّسع تدريجياً إن لم يقبله أحد (45ث ← ×1.5، 120ث ← ×2.5)
const reqRadiusKm=(b)=>{ const base=PRICING.dispatchRadiusKm||8; const age=Date.now()-(b.createdAt?.toMillis?.()||Date.now()); return age<45000?base:age<120000?base*1.5:base*2.5; };
const isNearReq=(b,loc)=>{ if(!loc||b.originLat==null||b.originLng==null) return true; /* موقع غير معروف: لا نخفي الطلب */ return getDistKm(loc.lat,loc.lng,b.originLat,b.originLng)<=reqRadiusKm(b); };
const openNavigation=(lat,lng)=>window.open(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving&dir_action=navigate`,"_blank");

// تنبيه صوتي + اهتزاز عند وصول طلب جديد — لا يعتمد على ملف صوت خارجي (Web Audio API)
// ولا يعتمد فقط على وصول إشعار FCM، بل يُطلق أيضاً مباشرة عند ظهور طلب جديد في قائمة onSnapshot
// حتى لو تأخر أو فشل الإشعار نفسه، طالما التطبيق ما زال مفتوحاً (في الواجهة أو الخلفية القريبة)
//
// ملاحظة مهمة: المتصفحات تمنع تشغيل أي صوت عبر Web Audio API ما لم يُفعَّل عبر لمسة
// حقيقية من المستخدم أولاً — أي AudioContext يُنشأ داخل مستمع Firestore (وليس عبر ضغطة
// مباشرة) يبقى "معلّقاً" (suspended) ولا يصدر صوتاً أبداً رغم عدم وجود أي خطأ ظاهر.
// الحل: سياق صوتي واحد دائم يُفعَّل مرة واحدة عند أول تفاعل حقيقي (زر "تفعيل الاتصال")
// ثم يُعاد استخدامه لاحقاً من أي مكان دون الحاجة لتفاعل جديد.
let sharedAudioCtx = null;
const unlockAudio=()=>{
  unlockSound();
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if(!AudioCtx) return;
    if(!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
    if(sharedAudioCtx.state==="suspended") sharedAudioCtx.resume();
    // نغمة صامتة قصيرة جداً لإتمام "الفتح" الفعلي للسياق على بعض المتصفحات
    const g = sharedAudioCtx.createGain(); g.gain.value = 0;
    const o = sharedAudioCtx.createOscillator(); o.connect(g); g.connect(sharedAudioCtx.destination);
    o.start(); o.stop(sharedAudioCtx.currentTime+0.01);
  } catch(e){}
  try { navigator.vibrate?.(1); } catch(e){}
};
const alertNewBooking=()=>{
  try { navigator.vibrate?.([500,150,500,150,500,150,500]); } catch(e){}
  playAlert();
  try {
    if(!sharedAudioCtx) return; // لم يُفعَّل السياق الصوتي بعد (لم يضغط المستخدم على أي شيء بعد)
    if(sharedAudioCtx.state==="suspended") sharedAudioCtx.resume();
    const ctx = sharedAudioCtx;
    // صفارة قوية: موجة مربعة تتناوب بين نغمتين (أعلى وضوحاً من النغمة الناعمة القديمة)
    [[0,988],[0.28,740],[0.56,988],[0.84,740],[1.12,988]].forEach(([delay,freq])=>{
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "square";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime+delay);
      gain.gain.exponentialRampToValueAtTime(0.7, ctx.currentTime+delay+0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime+delay+0.26);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(ctx.currentTime+delay);
      osc.stop(ctx.currentTime+delay+0.28);
    });
  } catch(e){}
};

const WILAYAS=["01 - أدرار","02 - الشلف","03 - الأغواط","04 - أم البواقي","05 - باتنة","06 - بجاية","07 - بسكرة","08 - بشار","09 - البليدة","10 - البويرة","11 - تمنراست","12 - تبسة","13 - تلمسان","14 - تيارت","15 - تيزي وزو","16 - الجزائر العاصمة","17 - الجلفة","18 - جيجل","19 - سطيف","20 - سعيدة","21 - سكيكدة","22 - سيدي بلعباس","23 - عنابة","24 - قالمة","25 - قسنطينة","26 - المدية","27 - مستغانم","28 - المسيلة","29 - معسكر","30 - ورقلة","31 - وهران","32 - البيض","33 - إليزي","34 - برج بوعريريج","35 - بومرداس","36 - الطارف","37 - تندوف","38 - تيسمسيلت","39 - الوادي","40 - خنشلة","41 - سوق أهراس","42 - تيبازة","43 - ميلة","44 - عين الدفلى","45 - النعامة","46 - عين تموشنت","47 - غرداية","48 - غليزان","49 - تيميمون","50 - برج باجي مختار","51 - أولاد جلال","52 - بني عباس","53 - عين صالح","54 - إن قزام","55 - تقرت","56 - جانت","57 - المغير","58 - المنيعة","59 - بريكة","60 - أفلو","61 - الأبيض سيدي الشيخ","62 - قصر الشلالة","63 - بوسعادة","64 - مسعد","65 - عين وسارة","66 - بئر العاتر","67 - القنطرة","68 - العريشة","69 - قصر البخاري"];
const CAR_BRANDS=["RENAULT","PEUGEOT","TOYOTA","HYUNDAI","KIA","VOLKSWAGEN","DACIA","FORD","NISSAN","MERCEDES","BMW","SUZUKI","MITSUBISHI","SEAT","OPEL","CITROEN","FIAT","HONDA","MAZDA","CHEVROLET","أخرى (أدخل يدوياً)"];
const CAR_MODELS={ RENAULT:["Clio","Symbol","Logan","Megane","Kangoo","Fluence","Captur"],PEUGEOT:["206","207","208","301","308","405","406","Partner"],TOYOTA:["Corolla","Yaris","Camry","RAV4","Hilux"],HYUNDAI:["i10","i20","i30","Accent","Elantra","Tucson"],KIA:["Picanto","Rio","Cerato","Sportage"],VOLKSWAGEN:["Golf","Polo","Passat","Tiguan","Jetta"],DACIA:["Logan","Sandero","Duster","Dokker","Lodgy"],FORD:["Fiesta","Focus","Fusion","Transit"],NISSAN:["Micra","Sunny","Almera","Tiida","Qashqai"],MERCEDES:["C200","E200","A180","Sprinter","Vito"],BMW:["316i","318i","320i","520i"],SUZUKI:["Alto","Swift","Vitara","Jimny"],MITSUBISHI:["Lancer","Colt","Galant","Outlander"],SEAT:["Ibiza","Leon","Altea"],OPEL:["Corsa","Astra","Vectra","Zafira"],CITROEN:["C3","C4","C5","Berlingo"],FIAT:["Punto","Bravo","Tipo","Doblo"],HONDA:["Jazz","Civic","Accord","CR-V"],MAZDA:["Mazda2","Mazda3","Mazda6","CX-5"],CHEVROLET:["Aveo","Cruze","Captiva","Spark"],"أخرى (أدخل يدوياً)":[] };
const YEARS=Array.from({length:30},(_,i)=>String(2024-i));
const COLORS=["أبيض","أسود","رمادي","فضي","أحمر","أزرق","أخضر","بيج","بني","برتقالي","بنفسجي","ذهبي","أصفر"];
const STEPS=[{id:"info",label:"معلوماتك",icon:"👤"},{id:"vehicle",label:"السيارة",icon:"🚗"},{id:"docs",label:"الوثائق",icon:"📄"}];

const REPORT_REASONS_PASSENGER=["سلوك غير لائق","إلغاء متكرر بعد القبول","معلومات مزيفة","تحرش أو إزعاج","رفض الدفع","تهديد أو عنف","أخرى"];

// ===== REPORT MODAL =====
function DriverReportModal({ targetId, targetName, driverId, driverName, onClose }) {
  const [selected,setSelected]=useState("");
  const [custom,setCustom]=useState("");
  const [saving,setSaving]=useState(false);
  const [done,setDone]=useState(false);
  const handleSubmit=async()=>{
    if(!selected) return; setSaving(true);
    try { await addDoc(collection(db,"reports"),{targetId,targetName,targetType:"passenger",reporterId:driverId,reporterName:driverName,reason:selected==="أخرى"?custom:selected,status:"pending",createdAt:serverTimestamp()}); setDone(true); } catch(e){}
    setSaving(false);
  };
  return (
    <div style={{ position:"fixed",inset:0,background:"rgba(0,0,0,0.7)",display:"flex",alignItems:"flex-end",justifyContent:"center",zIndex:2000,backdropFilter:"blur(4px)" }}>
      <div style={{ background:C.card,borderRadius:"24px 24px 0 0",padding:"28px 24px 40px",width:"100%",maxWidth:430,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir() }}>
        {done?(
          <div style={{ textAlign:"center",padding:"20px 0" }}>
            <div style={{ fontSize:56,marginBottom:12 }}>✅</div>
            <div style={{ fontWeight:900,fontSize:18,color:C.text,marginBottom:8 }}>{tt("تم إرسال التبليغ")}</div>
            <button onClick={onClose} style={{ background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:14,padding:"12px 32px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer" }}>{tt("إغلاق")}</button>
          </div>
        ):(
          <>
            <div style={{ textAlign:"center",marginBottom:20 }}><div style={{ fontSize:40,marginBottom:8 }}>🚨</div><div style={{ fontWeight:900,fontSize:18,color:C.text }}>{tt("تبليغ عن")} {targetName}</div></div>
            <div style={{ display:"flex",flexDirection:"column",gap:8,marginBottom:16 }}>
              {REPORT_REASONS_PASSENGER.map((r,i)=>(
                <div key={i} onClick={()=>setSelected(r)} style={{ padding:"12px 16px",borderRadius:12,border:`2px solid ${selected===r?C.red:C.border}`,background:selected===r?C.redLight:C.bg,cursor:"pointer",fontSize:14,color:selected===r?C.red:C.text,fontWeight:selected===r?700:500,display:"flex",alignItems:"center",gap:10 }}>
                  <div style={{ width:18,height:18,borderRadius:"50%",border:`2px solid ${selected===r?C.red:C.textLight}`,background:selected===r?C.red:"transparent",flexShrink:0 }} />{dv(r)}
                </div>
              ))}
            </div>
            {selected==="أخرى"&&<textarea value={custom} onChange={e=>setCustom(e.target.value)} rows={3} style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:12,padding:"12px 16px",fontFamily:"inherit",fontSize:14,color:C.text,outline:"none",resize:"none",direction:dir(),marginBottom:12 }} />}
            <div style={{ display:"flex",gap:10 }}>
              <button onClick={onClose} style={{ flex:1,background:C.border,border:"none",borderRadius:14,padding:14,color:C.text,fontFamily:"inherit",fontWeight:600,cursor:"pointer" }}>{tt("إلغاء")}</button>
              <button onClick={handleSubmit} disabled={!selected||saving} style={{ flex:2,background:selected?`linear-gradient(135deg,${C.red},#dc2626)`:C.border,border:"none",borderRadius:14,padding:14,color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:selected?"pointer":"default" }}>
                {saving?tt("جارٍ..."):tt("🚨 إرسال التبليغ")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ===== تغيير / استرجاع كود الحساب (السائق يسجّل دخوله برقم الهاتف + كود، لا بريد إلكتروني) =====
function DriverPinChange({ uid, phone, currentPin, onClose }) {
  const [mode,setMode]=useState("choose"); // choose | knowOld | forgotPhone | forgotOtp | newPin
  const [oldPin,setOldPin]=useState("");
  const [phoneInput,setPhoneInput]=useState(phone||"");
  const [otp,setOtp]=useState("");
  const [confirmResult,setConfirmResult]=useState(null);
  const [newPin,setNewPin]=useState("");
  const [newPinConfirm,setNewPinConfirm]=useState("");
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState("");
  const [done,setDone]=useState(false);

  const [viaOld,setViaOld]=useState(false);
  const checkOldPin=()=>{
    if(!oldPin){ setError(tt("أدخل كلمة المرور الحالية")); return; }
    // يُتحقق من الكود القديم على الخادم عند الحفظ
    setError(""); setViaOld(true); setMode("newPin");
  };

  const sendOtp=async()=>{
    const digits=phoneInput.replace(/\D/g,"");
    if(digits.length<9){ setError(tt("أدخل رقم هاتف صحيح")); return; }
    setLoading(true); setError("");
    try {
      const fullPhone=`+213${digits.replace(/^0/,"")}`;
      if(fullPhone!==phone){ setError(tt("هذا الرقم غير مطابق لرقم حسابك المسجّل")); setLoading(false); return; }
      const sendOtpTwilio=httpsCallable(cloudFunctions,"sendOtpTwilio");
      await sendOtpTwilio({ phone:fullPhone, channel:"sms" });
      setConfirmResult({ phone:fullPhone });
      setMode("forgotOtp");
    } catch(e){ setError(tt("تعذر إرسال الرمز، حاول مجدداً")); }
    setLoading(false);
  };

  const verifyOtp=async()=>{
    if(otp.length<4){ setError(tt("أدخل الرمز المرسل إليك")); return; }
    setLoading(true); setError("");
    try {
      const verifyOtpTwilio=httpsCallable(cloudFunctions,"verifyOtpTwilio");
      const { data }=await verifyOtpTwilio({ phone:confirmResult.phone, code:otp });
      if(data?.uid!==uid){ setError(tt("تعذر التحقق من حسابك")); setLoading(false); return; }
      setMode("newPin");
    } catch(e){ setError(tt("رمز خاطئ أو منتهي الصلاحية")); }
    setLoading(false);
  };

  const savePin=async()=>{
    if(newPin.length<4){ setError(tt("كلمة المرور قصيرة (4 أحرف على الأقل)")); return; }
    if(newPin!==newPinConfirm){ setError(tt("الكودان غير متطابقان")); return; }
    setLoading(true); setError("");
    try { await httpsCallable(cloudFunctions,"setPin")({ pin:newPin, ...(viaOld?{ oldPin }:{}) }); setDone(true); }
    catch(e){ setError(/الحالية|غير صحيحة|قفل|actuel|current|incorrect/i.test(e?.message||"")?tt("كلمة المرور الحالية غير صحيحة"):tt("تعذر الحفظ، حاول مجدداً")); }
    setLoading(false);
  };

  return (
    <div style={{ position:"fixed",inset:0,background:"rgba(0,0,0,0.7)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:2000,backdropFilter:"blur(4px)",padding:20 }}>
      <div style={{ background:C.card,borderRadius:24,padding:28,width:"100%",maxWidth:380,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir(),border:`1px solid ${C.border}` }}>
        {done?(
          <div style={{ textAlign:"center" }}>
            <div style={{ fontSize:56,marginBottom:12 }}>✅</div>
            <div style={{ fontWeight:900,fontSize:18,color:C.text,marginBottom:8 }}>{tt("تم تغيير كود حسابك بنجاح")}</div>
            <button onClick={onClose} style={{ background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:14,padding:"12px 32px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer" }}>{tt("موافق")}</button>
          </div>
        ):(<>
          <div style={{ textAlign:"center",marginBottom:20 }}><div style={{ fontSize:48,marginBottom:8 }}>🔐</div><div style={{ fontWeight:900,fontSize:18,color:C.text }}>{tt("تغيير كود حسابك")}</div></div>

          {mode==="choose"&&(
            <div style={{ display:"flex",flexDirection:"column",gap:10 }}>
              <button onClick={()=>{setMode("knowOld");setError("");}} style={{ background:C.bg,border:`1px solid ${C.border}`,borderRadius:14,padding:14,color:C.text,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14 }}>{tt("أعرف كودي الحالي")}</button>
              <button onClick={()=>{setMode("forgotPhone");setError("");}} style={{ background:C.bg,border:`1px solid ${C.border}`,borderRadius:14,padding:14,color:C.orange,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14 }}>{tt("نسيت الكود")}</button>
              <button onClick={onClose} style={{ background:"none",border:"none",color:C.textMuted,fontFamily:"inherit",cursor:"pointer",fontSize:13,marginTop:6 }}>{tt("إلغاء")}</button>
            </div>
          )}

          {mode==="knowOld"&&(<>
            <input value={oldPin} onChange={e=>setOldPin(e.target.value)} placeholder={tt("كلمة المرور الحالية")} type="password" style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:14,padding:"14px 16px",fontFamily:"inherit",fontSize:14,color:C.text,outline:"none",direction:"ltr",textAlign:"left",marginBottom:12 }} />
            {error&&<div style={{ background:C.redLight,borderRadius:12,padding:"10px 14px",fontSize:13,color:C.red,marginBottom:12 }}>{error}</div>}
            <div style={{ display:"flex",gap:10 }}>
              <button onClick={onClose} style={{ flex:1,background:C.border,border:"none",borderRadius:14,padding:14,color:C.text,fontFamily:"inherit",fontWeight:600,cursor:"pointer" }}>{tt("إلغاء")}</button>
              <button onClick={checkOldPin} style={{ flex:2,background:`linear-gradient(135deg,#1c1a1d,#5b3fe6)`,border:"none",borderRadius:14,padding:14,color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer" }}>{tt("متابعة")}</button>
            </div>
          </>)}

          {mode==="forgotPhone"&&(<>
            <input value={phoneInput} onChange={e=>setPhoneInput(e.target.value)} placeholder={tt("رقم هاتفك")} type="tel" style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:14,padding:"14px 16px",fontFamily:"inherit",fontSize:14,color:C.text,outline:"none",direction:"ltr",textAlign:"left",marginBottom:12 }} />
            {error&&<div style={{ background:C.redLight,borderRadius:12,padding:"10px 14px",fontSize:13,color:C.red,marginBottom:12 }}>{error}</div>}
            <div style={{ display:"flex",gap:10 }}>
              <button onClick={onClose} style={{ flex:1,background:C.border,border:"none",borderRadius:14,padding:14,color:C.text,fontFamily:"inherit",fontWeight:600,cursor:"pointer" }}>{tt("إلغاء")}</button>
              <button onClick={sendOtp} disabled={loading} style={{ flex:2,background:`linear-gradient(135deg,${C.orange},${C.orangeDark})`,border:"none",borderRadius:14,padding:14,color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",opacity:loading?0.7:1 }}>{loading?tt("جارٍ الإرسال..."):tt("📩 إرسال الرمز")}</button>
            </div>
          </>)}

          {mode==="forgotOtp"&&(<>
            <div style={{ fontSize:13,color:C.textMuted,marginBottom:12,textAlign:"center" }}>{tt("أدخل الرمز المرسل إلى هاتفك")}</div>
            <input value={otp} onChange={e=>setOtp(e.target.value.replace(/\D/g,""))} placeholder="000000" maxLength={6} style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:14,padding:"14px 16px",fontFamily:"inherit",fontSize:20,letterSpacing:6,color:C.text,outline:"none",direction:"ltr",textAlign:"center",marginBottom:12 }} />
            {error&&<div style={{ background:C.redLight,borderRadius:12,padding:"10px 14px",fontSize:13,color:C.red,marginBottom:12 }}>{error}</div>}
            <div style={{ display:"flex",gap:10 }}>
              <button onClick={onClose} style={{ flex:1,background:C.border,border:"none",borderRadius:14,padding:14,color:C.text,fontFamily:"inherit",fontWeight:600,cursor:"pointer" }}>{tt("إلغاء")}</button>
              <button onClick={verifyOtp} disabled={loading} style={{ flex:2,background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:14,padding:14,color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",opacity:loading?0.7:1 }}>{loading?tt("جارٍ التحقق..."):tt("✅ تحقق")}</button>
            </div>
          </>)}

          {mode==="newPin"&&(<>
            <input value={newPin} onChange={e=>setNewPin(e.target.value)} placeholder={tt("كلمة المرور الجديدة")} type="password" style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:14,padding:"14px 16px",fontFamily:"inherit",fontSize:14,color:C.text,outline:"none",direction:"ltr",textAlign:"left",marginBottom:10 }} />
            <input value={newPinConfirm} onChange={e=>setNewPinConfirm(e.target.value)} placeholder={tt("تأكيد كلمة المرور الجديدة")} type="password" style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:14,padding:"14px 16px",fontFamily:"inherit",fontSize:14,color:C.text,outline:"none",direction:"ltr",textAlign:"left",marginBottom:12 }} />
            {error&&<div style={{ background:C.redLight,borderRadius:12,padding:"10px 14px",fontSize:13,color:C.red,marginBottom:12 }}>{error}</div>}
            <div style={{ display:"flex",gap:10 }}>
              <button onClick={onClose} style={{ flex:1,background:C.border,border:"none",borderRadius:14,padding:14,color:C.text,fontFamily:"inherit",fontWeight:600,cursor:"pointer" }}>{tt("إلغاء")}</button>
              <button onClick={savePin} disabled={loading} style={{ flex:2,background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:14,padding:14,color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",opacity:loading?0.7:1 }}>{loading?tt("جارٍ الحفظ..."):tt("💾 حفظ")}</button>
            </div>
          </>)}
        </>)}
      </div>
    </div>
  );
}

// ===== CHAT BOX =====
function ChatBox({ bookingId, userId, userName, otherName, onClose }) {
  const [messages,setMessages]=useState([]);
  const [text,setText]=useState("");
  const bottomRef=useRef(null);
  useEffect(()=>{
    if(!bookingId) return;
    const q=query(collection(db,"chats",bookingId,"messages"),orderBy("createdAt","asc"));
    const u=onSnapshot(q,snap=>setMessages(snap.docs.map(d=>({id:d.id,...d.data()}))));
    return()=>u();
  },[bookingId]);
  useEffect(()=>{ bottomRef.current?.scrollIntoView({behavior:"smooth"}); },[messages]);
  const sendMsg=async()=>{
    if(!text.trim()||!bookingId) return;
    const msg=text.trim(); setText("");
    try { await addDoc(collection(db,"chats",bookingId,"messages"),{text:msg,senderId:userId,senderName:userName,createdAt:serverTimestamp()}); } catch(e){}
  };
  return (
    <div style={{ position:"fixed",inset:0,background:C.bg,zIndex:1500,display:"flex",flexDirection:"column",fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir() }}>
      <div style={{ background:C.card,padding:"48px 20px 16px",display:"flex",alignItems:"center",gap:12,borderBottom:`1px solid ${C.border}` }}>
        <button onClick={onClose} style={{ width:36,height:36,borderRadius:10,background:`${C.blue}22`,border:"none",color:C.blue,cursor:"pointer",fontSize:16 }}>←</button>
        <div style={{ flex:1 }}><div style={{ fontWeight:800,fontSize:16,color:C.text }}>{tt("💬 المحادثة")}</div><div style={{ fontSize:12,color:C.textMuted }}>{otherName}</div></div>
        <div style={{ width:10,height:10,borderRadius:"50%",background:C.green,animation:"pulse 2s infinite" }} />
      </div>
      <div style={{ flex:1,overflowY:"auto",padding:"16px 20px",display:"flex",flexDirection:"column",gap:10 }}>
        {messages.length===0&&<div style={{ textAlign:"center",padding:"40px 0",color:C.textMuted,fontSize:13 }}>{tt("ابدأ المحادثة مع")} {otherName}</div>}
        {messages.map(m=>{
          const isMe=m.senderId===userId;
          return (
            <div key={m.id} style={{ display:"flex",justifyContent:isMe?"flex-start":"flex-end" }}>
              <div style={{ maxWidth:"75%",background:isMe?`linear-gradient(135deg,${C.green},${C.greenDark})`:C.card,borderRadius:isMe?"18px 18px 4px 18px":"18px 18px 18px 4px",padding:"10px 14px",border:isMe?"none":`1px solid ${C.border}` }}>
                <div style={{ fontSize:14,color:isMe?"#fff":C.text }}>{m.text}</div>
                <div style={{ fontSize:10,color:isMe?"#ffffff88":C.textLight,marginTop:4,textAlign:"left" }}>
                  {m.createdAt?.toDate?.()?.toLocaleTimeString(dl(),{hour:"2-digit",minute:"2-digit"})||""}
                </div>
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>
      <div style={{ background:C.card,padding:"12px 16px",borderTop:`1px solid ${C.border}`,display:"flex",gap:10,alignItems:"center" }}>
        <input value={text} onChange={e=>setText(e.target.value)} onKeyDown={e=>e.key==="Enter"&&sendMsg()} placeholder={tt("اكتب رسالة...")}
          style={{ flex:1,minWidth:0,background:C.bg,border:`1px solid ${C.border}`,borderRadius:24,padding:"12px 18px",fontFamily:"inherit",fontSize:14,color:C.text,outline:"none",direction:dir() }} />
        <button onClick={sendMsg} disabled={!text.trim()} style={{ width:46,height:46,borderRadius:"50%",background:text.trim()?`linear-gradient(135deg,${C.green},${C.greenDark})`:C.border,border:"none",cursor:text.trim()?"pointer":"default",display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,flexShrink:0 }}>➤</button>
      </div>
      <style>{`@keyframes pulse{0%,100%{opacity:1}50%{opacity:0.4}}`}</style>
    </div>
  );
}

// ===== SUBSCRIPTION SCREEN =====
function SubscriptionScreen({ uid, driverData, subscriptionEnabled, onBack }) {
  const [selected, setSelected] = useState(null);
  const [step, setStep] = useState("choose"); // choose | confirm | pending
  const [receipt, setReceipt] = useState(null);
  const [saving, setSaving] = useState(false);
  const receiptRef = useRef(null);

  const plans = [
    { id:"daily", label:tt("العرض اليومي"), price:100, duration:1, icon:"🌙", color:C.blue, desc:tt("24 ساعة كاملة") },
    { id:"weekly", label:tt("العرض الأسبوعي"), price:600, duration:7, icon:"📅", color:C.green, desc:tt("7 أيام · وفر 100 دج"), badge:tt("الأكثر طلباً") },
    { id:"monthly", label:tt("العرض الشهري"), price:2200, duration:30, icon:"📆", color:C.gold, desc:tt("30 يوماً · وفر 800 دج"), badge:tt("الأوفر") },
  ];

  const currentPlan = driverData?.subscription;
  const isActive = currentPlan?.status === "active" && currentPlan?.expiresAt?.toDate?.() > new Date();
  const daysLeft = isActive ? Math.ceil((currentPlan.expiresAt.toDate() - new Date()) / (1000*60*60*24)) : 0;

  const handleReceiptUpload = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try { setReceipt(await compressToBase64(file,1000)); } catch(err) {}
  };

  const credit = Math.min(driverData?.compensationCredit || 0, selected?.price || 0);
  const submitRequest = async () => {
    if (!selected || !receipt) return;
    setSaving(true);
    try {
      await setDoc(doc(db, "drivers", uid), {
        subscriptionRequest: {
          planId: selected.id,
          planLabel: selected.label,
          price: selected.price,
          creditApplied: credit,
          payable: selected.price - credit,
          duration: selected.duration,
          receipt,
          status: "pending",
          requestedAt: serverTimestamp(),
        }
      }, { merge: true });
      setStep("pending");
    } catch(e) { console.log(e); }
    setSaving(false);
  };

  // إذا الاشتراكات معطّلة
  if (!subscriptionEnabled) return (
    <div style={{ minHeight:"100vh", background:C.bg, fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif", direction:dir() }}>
      <div style={{ display:"flex", alignItems:"center", padding:"48px 20px 16px", gap:12 }}>
        <button onClick={onBack} style={{ width:40,height:40,borderRadius:12,background:C.card,border:`1px solid ${C.border}`,cursor:"pointer",fontSize:18,display:"flex",alignItems:"center",justifyContent:"center",color:C.text }}>←</button>
        <div style={{ fontWeight:800, fontSize:18, color:C.text }}>{tt("💳 الاشتراكات")}</div>
      </div>
      <div style={{ margin:"40px 20px", background:C.card, borderRadius:24, padding:40, border:`1px solid ${C.border}`, textAlign:"center" }}>
        <div style={{ fontSize:72, marginBottom:20 }}>🎁</div>
        <div style={{ fontWeight:900, fontSize:22, color:C.green, marginBottom:12 }}>{tt("التطبيق مجاني حالياً!")}</div>
        <div style={{ fontSize:14, color:C.textMuted, lineHeight:1.8, marginBottom:20 }}>
          
          {tt("استمتع بجميع مميزات AL-BURAQ مجاناً خلال فترة الإطلاق.")}<br/>
          
          {tt("سيتم إشعارك عند تفعيل نظام الاشتراكات.")}
        </div>
        <div style={{ background:C.goldLight, borderRadius:16, padding:"16px 20px", border:`1px solid ${C.gold}44` }}>
          <div style={{ fontSize:13, color:C.gold, fontWeight:700 }}>{tt("⭐ أنت من المستخدمين الأوائل")}</div>
          <div style={{ fontSize:12, color:C.textMuted, marginTop:4 }}>{tt("ستحصل على مزايا خاصة عند تفعيل الاشتراكات")}</div>
        </div>
      </div>
    </div>
  );

  return (
    <div style={{ minHeight:"100vh", background:C.bg, fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif", direction:dir(), paddingBottom:40 }}>
      <div style={{ display:"flex", alignItems:"center", padding:"48px 20px 16px", gap:12 }}>
        <button onClick={onBack} style={{ width:40,height:40,borderRadius:12,background:C.card,border:`1px solid ${C.border}`,cursor:"pointer",fontSize:18,display:"flex",alignItems:"center",justifyContent:"center",color:C.text }}>←</button>
        <div style={{ fontWeight:800, fontSize:18, color:C.text }}>{tt("💳 الاشتراكات")}</div>
      </div>

      {/* الاشتراك الحالي */}
      {isActive && (
        <div style={{ margin:"0 20px 16px", background:`linear-gradient(135deg,${C.green},${C.greenDark})`, borderRadius:20, padding:20, color:"#fff" }}>
          <div style={{ fontSize:13, opacity:0.8, marginBottom:4 }}>{tt("اشتراكك النشط")}</div>
          <div style={{ fontSize:20, fontWeight:900, marginBottom:4 }}>{currentPlan.planLabel}</div>
          <div style={{ fontSize:13, opacity:0.8 }}>{tt("⏳ يتبقى")} {daysLeft}  {tt("يوم")}</div>
        </div>
      )}

      {step === "choose" && (<>
        <div style={{ padding:"0 20px", marginBottom:16 }}>
          <div style={{ fontWeight:700, fontSize:14, color:C.text, marginBottom:12 }}>{tt("اختر عرضك")}</div>
          {plans.map(plan=>(
            <div key={plan.id} onClick={()=>setSelected(plan)}
              style={{ background:C.card, borderRadius:20, padding:20, marginBottom:10, border:`2px solid ${selected?.id===plan.id?plan.color:C.border}`, cursor:"pointer", position:"relative", overflow:"hidden", transition:"all 0.2s" }}>
              {plan.badge && <div style={{ position:"absolute", top:12, left:12, background:plan.color, color:"#fff", borderRadius:20, padding:"3px 10px", fontSize:11, fontWeight:700 }}>{plan.badge}</div>}
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center" }}>
                <div style={{ display:"flex", gap:12, alignItems:"center" }}>
                  <div style={{ width:48,height:48,borderRadius:14,background:`${plan.color}22`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:24 }}>{plan.icon}</div>
                  <div>
                    <div style={{ fontWeight:800, fontSize:15, color:C.text }}>{plan.label}</div>
                    <div style={{ fontSize:12, color:C.textMuted, marginTop:2 }}>{plan.desc}</div>
                  </div>
                </div>
                <div style={{ textAlign:"left" }}>
                  <div style={{ fontWeight:900, fontSize:22, color:plan.color }}>{plan.price}  {tt("دج")}</div>
                  <div style={{ fontSize:11, color:C.textMuted }}>{plan.duration}  {tt("يوم")}</div>
                </div>
              </div>
              {selected?.id===plan.id && <div style={{ position:"absolute", top:0, left:0, right:0, height:3, background:plan.color, borderRadius:"20px 20px 0 0" }} />}
            </div>
          ))}
        </div>

        {/* معلومات الدفع */}
        <div style={{ margin:"0 20px 16px", background:C.card, borderRadius:20, padding:20, border:`1px solid ${C.border}` }}>
          <div style={{ fontWeight:700, fontSize:14, color:C.text, marginBottom:12 }}>{tt("💳 طريقة الدفع")}</div>
          <div style={{ display:"flex", flexDirection:"column", gap:10 }}>
            <div style={{ background:`${C.blue}15`, borderRadius:14, padding:"14px 16px", border:`1px solid ${C.blue}33` }}>
              <div style={{ fontWeight:700, color:C.blue, fontSize:13, marginBottom:4 }}>{tt("🏦 تحويل CCP / Baridimob")}</div>
              <div style={{ fontSize:13, color:C.text, fontWeight:700 }}>{tt("رقم الحساب:")} <span style={{ direction:"ltr", display:"inline-block" }}>{tt("00799999999 — كلي 99")}</span></div>
              <div style={{ fontSize:12, color:C.textMuted, marginTop:4 }}>{tt("الاسم: AL-BURAQ TAXI DZ")}</div>
            </div>
            <div style={{ background:`${C.green}15`, borderRadius:14, padding:"12px 16px", border:`1px solid ${C.green}33` }}>
              <div style={{ fontSize:12, color:C.green, fontWeight:700 }}>{tt("📌 بعد التحويل أرسل إيصال الدفع للتفعيل")}</div>
            </div>
          </div>
        </div>

        <div style={{ padding:"0 20px" }}>
          <button onClick={()=>selected&&setStep("confirm")} disabled={!selected}
            style={{ width:"100%", background:selected?`linear-gradient(135deg,${selected.color},${selected.color}cc)`:C.border, border:"none", borderRadius:16, padding:16, color:"#fff", fontFamily:"inherit", fontWeight:800, fontSize:16, cursor:selected?"pointer":"default" }}>
            {selected?tt("اشترك في {0} — {1} دج", selected.label, selected.price):tt("اختر عرضاً أولاً")}
          </button>
        </div>
      </>)}

      {step === "confirm" && selected && (
        <div style={{ padding:"0 20px" }}>
          <div style={{ background:C.card, borderRadius:20, padding:20, border:`1px solid ${C.border}`, marginBottom:16 }}>
            <div style={{ fontWeight:800, fontSize:16, color:C.text, marginBottom:16 }}>{tt("تأكيد الاشتراك")}</div>
            <div style={{ display:"flex", justifyContent:"space-between", padding:"10px 0", borderBottom:`1px solid ${C.border}` }}>
              <span style={{ color:C.textMuted }}>{tt("العرض")}</span>
              <span style={{ color:C.text, fontWeight:700 }}>{selected.label}</span>
            </div>
            <div style={{ display:"flex", justifyContent:"space-between", padding:"10px 0", borderBottom:`1px solid ${C.border}` }}>
              <span style={{ color:C.textMuted }}>{tt("المبلغ")}</span>
              <span style={{ color:selected.color, fontWeight:900, fontSize:18 }}>{selected.price}  {tt("دج")}</span>
            </div>
            {credit>0&&<>
              <div style={{ display:"flex", justifyContent:"space-between", padding:"10px 0", borderBottom:`1px solid ${C.border}` }}>
                <span style={{ color:"#ffd24d" }}>{tt("🎁 رصيد التعويض")}</span>
                <span style={{ color:"#ffd24d", fontWeight:900 }}>-{credit}  {tt("دج")}</span>
              </div>
              <div style={{ display:"flex", justifyContent:"space-between", padding:"10px 0", borderBottom:`1px solid ${C.border}` }}>
                <span style={{ color:C.text, fontWeight:700 }}>{tt("المطلوب دفعه")}</span>
                <span style={{ color:C.text, fontWeight:900, fontSize:18 }}>{selected.price-credit}  {tt("دج")}</span>
              </div>
            </>}
            <div style={{ display:"flex", justifyContent:"space-between", padding:"10px 0" }}>
              <span style={{ color:C.textMuted }}>{tt("المدة")}</span>
              <span style={{ color:C.text, fontWeight:700 }}>{selected.duration}  {tt("يوم")}</span>
            </div>
          </div>

          {/* رفع الإيصال */}
          <div style={{ background:C.card, borderRadius:20, padding:20, border:`1px solid ${C.border}`, marginBottom:16 }}>
            <div style={{ fontWeight:700, fontSize:14, color:C.text, marginBottom:12 }}>{tt("📸 إيصال الدفع")}</div>
            <input type="file" accept="image/*" ref={receiptRef} onChange={handleReceiptUpload} style={{ display:"none" }} />
            {receipt ? (
              <div style={{ position:"relative", borderRadius:12, overflow:"hidden", border:`2px solid ${C.green}` }}>
                <img src={receipt} alt={tt("إيصال")} style={{ width:"100%", maxHeight:200, objectFit:"cover", display:"block" }} />
                <div style={{ position:"absolute", top:8, right:8, background:C.green, borderRadius:20, padding:"3px 10px", fontSize:11, color:"#fff", fontWeight:700 }}>{tt("✅ تم الرفع")}</div>
                <button onClick={()=>receiptRef.current?.click()} style={{ position:"absolute", bottom:8, left:8, background:C.card, border:"none", borderRadius:8, padding:"6px 12px", color:C.text, fontFamily:"inherit", cursor:"pointer", fontSize:12, fontWeight:700 }}>{tt("🔄 تغيير")}</button>
              </div>
            ) : (
              <div onClick={()=>receiptRef.current?.click()} style={{ height:140, borderRadius:12, border:`2px dashed ${C.border}`, background:C.bg, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", gap:8, cursor:"pointer" }}>
                <span style={{ fontSize:36 }}>📷</span>
                <span style={{ fontSize:13, color:C.textMuted, fontWeight:600 }}>{tt("اضغط لرفع صورة الإيصال")}</span>
                <span style={{ fontSize:11, color:C.textLight }}>JPG, PNG</span>
              </div>
            )}
          </div>

          <div style={{ display:"flex", gap:10 }}>
            <button onClick={()=>setStep("choose")} style={{ flex:1, background:C.border, border:"none", borderRadius:14, padding:14, color:C.text, fontFamily:"inherit", fontWeight:600, cursor:"pointer" }}>{tt("← رجوع")}</button>
            <button onClick={submitRequest} disabled={!receipt||saving}
              style={{ flex:2, background:receipt?`linear-gradient(135deg,${selected.color},${selected.color}cc)`:C.border, border:"none", borderRadius:14, padding:14, color:"#fff", fontFamily:"inherit", fontWeight:800, cursor:receipt?"pointer":"default", fontSize:15 }}>
              {saving?tt("جارٍ الإرسال..."):tt("✅ إرسال طلب الاشتراك")}
            </button>
          </div>
        </div>
      )}

      {step === "pending" && (
        <div style={{ margin:"40px 20px", background:C.card, borderRadius:24, padding:40, border:`1px solid ${C.border}`, textAlign:"center" }}>
          <div style={{ fontSize:64, marginBottom:16 }}>⏳</div>
          <div style={{ fontWeight:900, fontSize:20, color:C.text, marginBottom:12 }}>{tt("طلبك قيد المراجعة")}</div>
          <div style={{ fontSize:13, color:C.textMuted, lineHeight:1.8, marginBottom:20 }}>
            
            {tt("سيتم مراجعة إيصال الدفع وتفعيل اشتراكك خلال")}<br/>
            <span style={{ color:C.orange, fontWeight:700 }}>{tt("24 ساعة كحد أقصى")}</span>
          </div>
          <button onClick={onBack} style={{ background:`linear-gradient(135deg,${C.green},${C.greenDark})`, border:"none", borderRadius:14, padding:"12px 32px", color:"#fff", fontFamily:"inherit", fontWeight:800, cursor:"pointer" }}>{tt("🏠 العودة للرئيسية")}</button>
        </div>
      )}
    </div>
  );
}

// ===== EARNINGS SCREEN =====
function EarningsScreen({ uid, driverData, onBack }) {
  const [rides,setRides]=useState([]);
  const [period,setPeriod]=useState("today");
  useEffect(()=>{
    const fetchRides=async()=>{
      try {
        const q=query(collection(db,"bookings"),where("driverId","==",uid),where("status","in",["completed","rated"]),orderBy("createdAt","desc"),limit(30));
        const snap=await getDocs(q);
        setRides(snap.docs.map(d=>({id:d.id,...d.data()})));
      } catch(e){console.log(e);}
    };
    fetchRides();
  },[uid]);

  const now=new Date();
  const filterRides=(r)=>{
    const d=r.createdAt?.toDate?.();
    if(!d) return false;
    if(period==="today") return d.toDateString()===now.toDateString();
    if(period==="week") return (now-d)<7*24*60*60*1000;
    if(period==="month") return d.getMonth()===now.getMonth()&&d.getFullYear()===now.getFullYear();
    return true;
  };
  const filtered=rides.filter(filterRides);
  const totalEarnings=filtered.reduce((s,r)=>s+(r.price||0),0);
  const totalKm=filtered.reduce((s,r)=>s+(r.distanceKm||0),0);

  return (
    <div style={{ minHeight:"100vh",background:C.bg,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir() }}>
      <div style={{ display:"flex",alignItems:"center",padding:"48px 20px 16px",gap:12 }}>
        <button onClick={onBack} style={{ width:40,height:40,borderRadius:12,background:C.card,border:`1px solid ${C.border}`,cursor:"pointer",fontSize:18,display:"flex",alignItems:"center",justifyContent:"center",color:C.text }}>←</button>
        <div style={{ fontWeight:800,fontSize:18,color:C.text }}>{tt("📊 الإيرادات والرحلات")}</div>
      </div>

      {/* Period selector */}
      <div style={{ display:"flex",gap:8,padding:"0 20px",marginBottom:16 }}>
        {[{id:"today",label:tt("اليوم")},{id:"week",label:tt("الأسبوع")},{id:"month",label:tt("الشهر")},{id:"all",label:tt("الكل")}].map(p=>(
          <button key={p.id} onClick={()=>setPeriod(p.id)} style={{ flex:1,padding:"8px",borderRadius:12,border:`1px solid ${period===p.id?C.green:C.border}`,background:period===p.id?C.greenLight:C.card,color:period===p.id?C.green:C.textMuted,fontFamily:"inherit",cursor:"pointer",fontSize:12,fontWeight:period===p.id?700:500 }}>
            {p.label}
          </button>
        ))}
      </div>

      {/* Stats */}
      <div style={{ display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,padding:"0 20px",marginBottom:16 }}>
        <div style={{ background:`linear-gradient(135deg,${C.green},${C.greenDark})`,borderRadius:20,padding:20,textAlign:"center" }}>
          <div style={{ fontSize:28,fontWeight:900,color:"#fff" }}>{totalEarnings.toLocaleString()}  {tt("دج")}</div>
          <div style={{ fontSize:12,color:"#ffffff88",marginTop:4 }}>{tt("إجمالي الإيرادات")}</div>
        </div>
        <div style={{ background:`linear-gradient(135deg,${C.blue},#5b3fe6)`,borderRadius:20,padding:20,textAlign:"center" }}>
          <div style={{ fontSize:28,fontWeight:900,color:"#fff" }}>{filtered.length}</div>
          <div style={{ fontSize:12,color:"#ffffff88",marginTop:4 }}>{tt("عدد الرحلات")}</div>
        </div>
        <div style={{ background:C.card,borderRadius:20,padding:16,border:`1px solid ${C.border}`,textAlign:"center" }}>
          <div style={{ fontSize:20,fontWeight:900,color:C.orange }}>{totalKm.toFixed(1)}  {tt("كم")}</div>
          <div style={{ fontSize:11,color:C.textMuted,marginTop:4 }}>{tt("المسافة الكلية")}</div>
        </div>
        <div style={{ background:C.card,borderRadius:20,padding:16,border:`1px solid ${C.border}`,textAlign:"center" }}>
          <div style={{ fontSize:20,fontWeight:900,color:C.yellow }}>⭐ {driverData?.rating||tt("جديد")}</div>
          <div style={{ fontSize:11,color:C.textMuted,marginTop:4 }}>{tt("متوسط التقييم")}</div>
        </div>
      </div>

      {/* Rides list */}
      <div style={{ padding:"0 20px 30px" }}>
        <div style={{ fontWeight:800,fontSize:14,color:C.text,marginBottom:12 }}>{tt("آخر الرحلات")}</div>
        {filtered.length===0&&<div style={{ textAlign:"center",padding:"30px 0",color:C.textMuted }}>{tt("لا توجد رحلات في هذه الفترة")}</div>}
        {filtered.map(r=>(
          <div key={r.id} style={{ background:C.card,borderRadius:16,padding:14,marginBottom:10,border:`1px solid ${C.border}` }}>
            <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8 }}>
              <div style={{ fontSize:12,color:C.textMuted }}>{r.createdAt?.toDate?.()?.toLocaleDateString(loc())||"—"}</div>
              <div style={{ fontWeight:900,fontSize:16,color:C.green }}>{r.price}  {tt("دج")}</div>
            </div>
            <div style={{ fontSize:13,color:C.text,marginBottom:2 }}>📍 {r.originText?.substring(0,30)||"—"}</div>
            <div style={{ fontSize:13,color:C.text,marginBottom:8 }}>🏁 {r.destText?.substring(0,30)||"—"}</div>
            <div style={{ display:"flex",gap:8 }}>
              <div style={{ background:`${C.blue}22`,borderRadius:10,padding:"4px 10px",fontSize:12,color:C.blue }}>{r.distanceKm?.toFixed(1)}  {tt("كم")}</div>
              {r.passengerRating&&<div style={{ background:C.yellowLight,borderRadius:10,padding:"4px 10px",fontSize:12,color:C.yellow }}>⭐ {r.passengerRating}</div>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ===== FIELDS =====
function SelectField({ label, value, onChange, options, placeholder, required=true }) {
  return (
    <div style={{ marginBottom:14 }}>
      <div style={{ fontSize:13,color:C.textMuted,marginBottom:6,fontWeight:600 }}>{label} {required&&"*"}</div>
      <div style={{ position:"relative" }}>
        <select value={value} onChange={e=>onChange(e.target.value)} style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:12,padding:"13px 16px",fontFamily:"inherit",fontSize:14,color:value?C.text:C.textLight,outline:"none",cursor:"pointer",appearance:"none",direction:dir() }}>
          <option value="" disabled>{placeholder}</option>
          {options.map(o=><option key={o} value={o}>{dv(o)}</option>)}
        </select>
        <div style={{ position:"absolute",left:14,top:"50%",transform:"translateY(-50%)",color:C.textMuted,pointerEvents:"none" }}>▼</div>
      </div>
    </div>
  );
}

function InputField({ label, value, onChange, placeholder, type="text", dir="rtl", required=true }) {
  return (
    <div style={{ marginBottom:14 }}>
      <div style={{ fontSize:13,color:C.textMuted,marginBottom:6,fontWeight:600 }}>{label} {required&&"*"}</div>
      <input type={type} value={value} onChange={e=>onChange(e.target.value)} placeholder={placeholder} style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:12,padding:"13px 16px",fontFamily:"inherit",fontSize:14,color:C.text,outline:"none",direction:dir,textAlign:dir==="ltr"?"left":"right" }} />
    </div>
  );
}

const compressToBase64=(file,maxWidth=720)=>new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=ev=>{ const img=new Image(); img.onload=()=>{ const canvas=document.createElement("canvas"); let{width,height}=img; if(width>maxWidth){height=(height*maxWidth)/width;width=maxWidth;} canvas.width=width;canvas.height=height;canvas.getContext("2d").drawImage(img,0,0,width,height); resolve(canvas.toDataURL("image/jpeg",0.6)); }; img.onerror=reject; img.src=ev.target.result; };
  reader.onerror=reject; reader.readAsDataURL(file);
});

function PhotoUpload({ label, preview, onSelect, required=true }) {
  const inputRef=useRef(null);
  return (
    <div style={{ marginBottom:16 }}>
      <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8 }}>
        <div style={{ fontSize:13,color:C.textMuted,fontWeight:600 }}>{label}</div>
        <div style={{ fontSize:11,color:required?C.orange:C.textLight,fontWeight:600 }}>{required?tt("إلزامي"):tt("اختياري")}</div>
      </div>
      <input type="file" accept="image/*" ref={inputRef} onChange={onSelect} style={{ display:"none" }} />
      {preview?(
        <div style={{ position:"relative",borderRadius:12,overflow:"hidden",border:`2px solid ${C.green}` }}>
          <img src={preview} alt={label} style={{ width:"100%",height:160,objectFit:"cover",display:"block" }} />
          <button onClick={()=>inputRef.current?.click()} style={{ position:"absolute",bottom:8,left:8,background:C.card,border:"none",borderRadius:8,padding:"6px 12px",color:C.text,fontFamily:"inherit",cursor:"pointer",fontSize:12,fontWeight:700 }}>{tt("🔄 تغيير")}</button>
          <div style={{ position:"absolute",top:8,right:8,background:C.green,borderRadius:20,padding:"3px 10px",fontSize:11,color:"#fff",fontWeight:700 }}>✅</div>
        </div>
      ):(
        <div onClick={()=>inputRef.current?.click()} style={{ height:130,borderRadius:12,border:`2px dashed ${C.border}`,background:C.bg,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:8,cursor:"pointer" }}>
          <span style={{ fontSize:32 }}>📷</span>
          <span style={{ fontSize:13,color:C.textMuted,fontWeight:600 }}>{tt("اضغط لرفع الصورة")}</span>
          <span style={{ fontSize:11,color:C.textLight }}>{tt("JPG, PNG — أقصى 5MB")}</span>
        </div>
      )}
    </div>
  );
}

// ===== VERIFICATION FORM =====
function DriverVerificationForm({ uid, userEmail, existingData, onDone, isUpdate=false, onSwitchRole }) {
  const [step,setStep]=useState(isUpdate?1:0);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState("");
  const [gender,setGender]=useState(existingData?.gender||"");
  const [firstName,setFirstName]=useState(existingData?.firstName||"");
  const [lastName,setLastName]=useState(existingData?.lastName||"");
  const [birthDate,setBirthDate]=useState(existingData?.birthDate||"");
  const [driverType,setDriverType]=useState(existingData?.driverType||"تاكسي");
  const [wilaya,setWilaya]=useState(existingData?.wilaya||"");
  const [daira,setDaira]=useState(existingData?.daira||"");
  const [hasLicense,setHasLicense]=useState(existingData?.hasLicense||false);
  const [hasCar,setHasCar]=useState(existingData?.hasCar||false);
  const [carYear,setCarYear]=useState(existingData?.carYear||"");
  const [carBrand,setCarBrand]=useState(existingData?.carBrand||"");
  const [carBrandManual,setCarBrandManual]=useState("");
  const [carModel,setCarModel]=useState(existingData?.carModel||"");
  const [carModelManual,setCarModelManual]=useState("");
  const [carColor,setCarColor]=useState(existingData?.carColor||"");
  const [plateNumber,setPlateNumber]=useState(existingData?.plateNumber||"");
  const [ownerConfirm,setOwnerConfirm]=useState(existingData?.ownerConfirm||"");
  const [selfieB64,setSelfieB64]=useState(null);
  const [carFrontB64,setCarFrontB64]=useState(null);
  const [carSideB64,setCarSideB64]=useState(null);
  const [grayCardB64,setGrayCardB64]=useState(null);
  const [licenseB64,setLicenseB64]=useState(null);
  const [insuranceB64,setInsuranceB64]=useState(null);
  const [taxiPermitB64,setTaxiPermitB64]=useState(null);
  const [inspectionB64,setInspectionB64]=useState(null);
  const isTaxi=driverType==="تاكسي";

  const isManualBrand=carBrand==="أخرى (أدخل يدوياً)";
  const finalBrand=isManualBrand?carBrandManual:carBrand;
  const isManualModel=isManualBrand||carModel==="أخرى";
  const finalModel=isManualModel?carModelManual:carModel;

  const handlePhoto=async(e,setter)=>{ const file=e.target.files[0];if(!file) return;if(file.size>5*1024*1024){setError(tt("الصورة أكبر من 5MB"));return;}setError("");try{setter(await compressToBase64(file));}catch{setError(tt("خطأ في الصورة"));} };
  const validateStep=()=>{
    if(step===0&&(!gender||!firstName||!lastName||!birthDate||!wilaya)){setError(tt("يرجى إكمال جميع الحقول ⚠️"));return false;}
    if(step===1&&(!carYear||!finalBrand||!finalModel||!carColor||!plateNumber||!ownerConfirm)){setError(tt("يرجى إكمال بيانات السيارة ⚠️"));return false;}
    if(step===0&&!hasLicense){setError(tt("رخصة السياقة السارية شرط للتسجيل كسائق ⚠️"));return false;}
    if(step===2&&!isUpdate&&(!selfieB64||!licenseB64||!carFrontB64||!carSideB64||!grayCardB64||!insuranceB64||(isTaxi&&!taxiPermitB64))){setError(tt("يرجى رفع جميع الوثائق الإلزامية (المعلَّمة *) ⚠️"));return false;}
    if(step===2&&isUpdate&&(!grayCardB64||!insuranceB64||!carFrontB64||!carSideB64)){setError(tt("عند تغيير السيارة: ارفع البطاقة الرمادية والتأمين وصورتَي السيارة ⚠️"));return false;}
    return true;
  };
  const handleSubmit=async()=>{
    if(!validateStep()) return;
    // التحقق من السن القانوني (18 سنة)
    if(birthDate && !isUpdate){
      const birth = new Date(birthDate);
      const today = new Date();
      let age = today.getFullYear() - birth.getFullYear();
      const m = today.getMonth() - birth.getMonth();
      if(m < 0 || (m===0 && today.getDate() < birth.getDate())) age--;
      if(age < 18){
        setError(tt("⚠️ يجب أن يكون عمرك 18 سنة أو أكثر للتسجيل كسائق"));
        return;
      }
    }
    setSaving(true);setError("");
    try {
      const updateData={ verificationStatus:"pending",carYear,carBrand:finalBrand,carModel:finalModel,carColor,plateNumber:plateNumber.trim().toUpperCase(),ownerConfirm,hasLicense,hasCar,grayCardUrl:grayCardB64,insuranceUrl:insuranceB64,inspectionUrl:inspectionB64||null,rejectionReason:null,submittedAt:serverTimestamp() };
      if(!isUpdate){
        const finalFirstName = existingData?.firstName || firstName;
        const finalLastName = existingData?.lastName || lastName;
        Object.assign(updateData,{ uid,email:userEmail||"",name:`${finalFirstName} ${finalLastName}`,firstName:finalFirstName,lastName:finalLastName,gender,birthDate,driverType,wilaya,daira,selfieUrl:selfieB64,carFrontUrl:carFrontB64,carSideUrl:carSideB64,licenseUrl:licenseB64,taxiPermitUrl:taxiPermitB64||null,role:"driver",isOnline:false,location:null,rating:0,totalRatings:0,totalRides:0,points:0 });
      }
      else { if(selfieB64) updateData.selfieUrl=selfieB64; if(carFrontB64) updateData.carFrontUrl=carFrontB64; if(carSideB64) updateData.carSideUrl=carSideB64; if(licenseB64) updateData.licenseUrl=licenseB64; if(taxiPermitB64) updateData.taxiPermitUrl=taxiPermitB64; }
      await setDoc(doc(db,"drivers",uid),updateData,{merge:true});
      onDone();
    } catch(err){setError(tt("خطأ: ")+(err.message||tt("حاول مرة أخرى")));}
    setSaving(false);
  };
  const modelOptions=carBrand&&!isManualBrand?[...(CAR_MODELS[carBrand]||[]),tt("أخرى")]:[];
  const stepsToShow=isUpdate?STEPS.slice(1):STEPS;
  const currentStepIdx=isUpdate?step-1:step;
  return (
    <div style={{ minHeight:"100vh",background:C.bg,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir() }}>
      <div style={{ background:C.card,padding:"48px 20px 20px",borderBottom:`1px solid ${C.border}` }}>
        <div style={{ fontSize:13,color:C.textMuted,marginBottom:4 }}>{isUpdate?tt("تحديث بيانات السيارة"):tt("توثيق حساب السائق")}</div>
        {onSwitchRole&&!isUpdate&&<button onClick={()=>onSwitchRole("passenger")} style={{ float:"left",background:"none",border:`1px solid ${C.border}`,borderRadius:10,padding:"6px 12px",color:C.textMuted,fontFamily:"inherit",fontSize:12,cursor:"pointer" }}>{tt("🧍 العودة لحساب الراكب")}</button>}
        <div style={{ fontSize:20,fontWeight:900,color:C.text,marginBottom:16 }}>{STEPS[step].icon} {tt(STEPS[step].label)}</div>
        <div style={{ display:"flex",gap:6 }}>{stepsToShow.map((s,i)=><div key={s.id} style={{ flex:1,height:4,borderRadius:2,background:i<=currentStepIdx?C.orange:C.border,transition:"all 0.3s" }} />)}</div>
      </div>
      <div style={{ padding:"20px 20px 120px" }}>
        {step===0&&!isUpdate&&(<>
          <SelectField label={tt("الجنس")} value={gender} onChange={setGender} placeholder={tt("اختر الجنس")} options={["ذكر","أنثى"]} />
          <InputField label={tt("الاسم")} value={firstName} onChange={setFirstName} placeholder={tt("أدخل اسمك")} />
          <InputField label={tt("اللقب")} value={lastName} onChange={setLastName} placeholder={tt("أدخل لقبك")} />
          <div style={{ marginBottom:14 }}>
            <div style={{ fontSize:13,color:C.textMuted,marginBottom:6,fontWeight:600 }}>{tt("تاريخ الميلاد *")}</div>
            <BirthDatePicker value={birthDate} onChange={setBirthDate} />
          </div>
          <SelectField label={tt("نوع السائق")} value={driverType} onChange={setDriverType} placeholder={tt("اختر")} options={["تاكسي","سيارة خاصة","حافلة صغيرة"]} />
          <SelectField label={tt("الولاية")} value={wilaya} onChange={setWilaya} placeholder={tt("اختر ولايتك")} options={WILAYAS} />
          <InputField label={tt("الدائرة")} value={daira} onChange={setDaira} placeholder={tt("أدخل الدائرة")} required={false} />
          <div style={{ background:C.card,borderRadius:14,padding:16,marginBottom:14,border:`1px solid ${C.border}` }}>
            {[{label:tt("لديّ سيارة خاصة"),value:hasCar,set:setHasCar},{label:tt("لديّ رخصة سياقة سارية"),value:hasLicense,set:setHasLicense}].map((item,i)=>(
              <div key={i} onClick={()=>item.set(!item.value)} style={{ display:"flex",alignItems:"center",gap:12,padding:"10px 0",cursor:"pointer",borderBottom:i===0?`1px solid ${C.border}`:"none" }}>
                <div style={{ width:22,height:22,borderRadius:6,border:`2px solid ${item.value?C.orange:C.border}`,background:item.value?C.orange:"transparent",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0 }}>{item.value&&<span style={{ color:"#fff",fontSize:13,fontWeight:900 }}>✓</span>}</div>
                <span style={{ fontSize:13,color:C.text }}>{item.label}</span>
              </div>
            ))}
          </div>
        </>)}
        {step===1&&(<>
          {isUpdate&&<div style={{ background:`${C.orange}22`,borderRadius:12,padding:"10px 14px",marginBottom:16,border:`1px solid ${C.orange}44` }}><div style={{ fontSize:12,color:C.orange,fontWeight:600 }}>{tt("🔄 أدخل بيانات سيارتك الجديدة — ستُعاد المصادقة من الإدارة")}</div></div>}
          <SelectField label={tt("سنة الصنع")} value={carYear} onChange={setCarYear} placeholder={tt("اختر السنة")} options={YEARS} />
          <SelectField label={tt("الماركة")} value={carBrand} onChange={v=>{setCarBrand(v);setCarModel("");setCarModelManual("");setCarBrandManual("");}} placeholder={tt("اختر الماركة")} options={CAR_BRANDS} />
          {isManualBrand&&<InputField label={tt("أدخل الماركة يدوياً")} value={carBrandManual} onChange={setCarBrandManual} placeholder={tt("مثال: LADA...")} dir="ltr" />}
          {!isManualBrand&&carBrand&&<SelectField label={tt("الموديل")} value={carModel} onChange={setCarModel} placeholder={tt("اختر الموديل")} options={modelOptions} />}
          {(isManualBrand||carModel==="أخرى")&&<InputField label={tt("أدخل الموديل يدوياً")} value={carModelManual} onChange={setCarModelManual} placeholder={tt("مثال: 206 Plus...")} dir="ltr" />}
          <SelectField label={tt("اللون")} value={carColor} onChange={setCarColor} placeholder={tt("اختر اللون")} options={COLORS} />
          <div style={{ marginBottom:14 }}>
            <div style={{ fontSize:13,color:C.textMuted,marginBottom:6,fontWeight:600 }}>{tt("رقم اللوحة *")}</div>
            <div style={{ display:"flex",gap:8 }}>
              <div style={{ background:C.greenLight,border:`1px solid ${C.green}44`,borderRadius:10,padding:"12px 14px",fontSize:14,color:C.green,fontWeight:700,whiteSpace:"nowrap" }}>🇩🇿 DZ</div>
              <input value={plateNumber} onChange={e=>setPlateNumber(e.target.value.toUpperCase())} placeholder="213-01-DZ" maxLength={15} style={{ flex:1,background:C.bg,border:`1px solid ${C.border}`,borderRadius:12,padding:"13px 16px",fontFamily:"inherit",fontSize:15,color:C.text,outline:"none",direction:"ltr",textAlign:"left",fontWeight:700 }} />
            </div>
          </div>
          <SelectField label={tt("هل تملك إذن باستخدام السيارة؟")} value={ownerConfirm} onChange={setOwnerConfirm} placeholder={tt("اختر")} options={["نعم، أنا المالك","نعم، لديّ إذن المالك"]} />
        </>)}
        {step===2&&(<>
          {isUpdate&&<div style={{ background:`${C.blue}15`,borderRadius:12,padding:"10px 14px",marginBottom:16,border:`1px solid ${C.blue}44` }}><div style={{ fontSize:12,color:C.blue,fontWeight:600 }}>{tt("📌 عند تغيير السيارة: البطاقة الرمادية والتأمين وصورتا السيارة إلزامية")}</div></div>}
          <div style={{ fontSize:12,color:C.textMuted,marginBottom:12,lineHeight:1.7 }}>{tt("الوثائق المعلَّمة بـ * إلزامية. تُستعمل للتحقق من هويتك وسيارتك فقط ولا تُعرض للركاب.")}</div>
          <PhotoUpload label={tt("🤳 صورة شخصية واضحة للوجه *")} preview={selfieB64} onSelect={e=>handlePhoto(e,setSelfieB64)} required={!isUpdate} />
          <PhotoUpload label={tt("🪪 رخصة السياقة (الوجه الأمامي) *")} preview={licenseB64} onSelect={e=>handlePhoto(e,setLicenseB64)} required={!isUpdate} />
          <PhotoUpload label={tt("📄 البطاقة الرمادية *")} preview={grayCardB64} onSelect={e=>handlePhoto(e,setGrayCardB64)} required={true} />
          <PhotoUpload label={tt("🛡️ شهادة التأمين السارية *")} preview={insuranceB64} onSelect={e=>handlePhoto(e,setInsuranceB64)} required={true} />
          <PhotoUpload label={tt("🚗 صورة السيارة من الأمام (اللوحة ظاهرة) *")} preview={carFrontB64} onSelect={e=>handlePhoto(e,setCarFrontB64)} required={true} />
          <PhotoUpload label={tt("🚗 صورة السيارة من الجانب *")} preview={carSideB64} onSelect={e=>handlePhoto(e,setCarSideB64)} required={true} />
          {isTaxi&&<PhotoUpload label={tt("🚖 رخصة استغلال سيارة الأجرة *")} preview={taxiPermitB64} onSelect={e=>handlePhoto(e,setTaxiPermitB64)} required={!isUpdate} />}
          <PhotoUpload label={tt("🔧 شهادة المراقبة التقنية (اختياري)")} preview={inspectionB64} onSelect={e=>handlePhoto(e,setInspectionB64)} required={false} />
        </>)}
        {error&&<div style={{ background:C.redLight,borderRadius:12,padding:"12px 16px",color:C.red,fontSize:13,marginBottom:16,border:`1px solid ${C.red}44`,textAlign:"center" }}>{error}</div>}
        <div style={{ display:"flex",gap:10,marginTop:8 }}>
          {step>(isUpdate?1:0)&&<button onClick={()=>{setStep(s=>s-1);setError("");}} style={{ flex:1,background:C.border,border:"none",borderRadius:14,padding:"14px",color:C.text,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14 }}>{tt("← السابق")}</button>}
          {step<STEPS.length-1
            ?<button onClick={()=>{if(validateStep()){setError("");setStep(s=>s+1);}}} style={{ flex:2,background:`linear-gradient(135deg,${C.orange},${C.orangeDark})`,border:"none",borderRadius:14,padding:"14px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:15 }}>{tt("التالي →")}</button>
            :<button onClick={handleSubmit} disabled={saving} style={{ flex:2,background:saving?C.border:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:14,padding:"14px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:saving?"default":"pointer",fontSize:15,opacity:saving?0.7:1,display:"flex",alignItems:"center",justifyContent:"center",gap:8 }}>
              {saving?<><span style={{ width:16,height:16,border:"2px solid #fff",borderTopColor:"transparent",borderRadius:"50%",display:"inline-block",animation:"spin 1s linear infinite" }} />{tt("جارٍ الحفظ...")}</>:tt("✅ إرسال للمراجعة")}
            </button>}
        </div>
      </div>
      <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
    </div>
  );
}

function useDriverStatus(uid) {
  const [status,setStatus]=useState(null);
  const [data,setData]=useState(null);
  const [loading,setLoading]=useState(true);
  const live=useRef({t:0,on:false});
  useEffect(()=>{
    if(!uid){setLoading(false);return;}
    const u=onSnapshot(doc(db,"drivers",uid),snap=>{if(snap.exists()){const d=snap.data();setStatus(d.verificationStatus||"none");setData(d);
      // نسخة عامة مصغّرة لموقع السائق (للخريطة عند الركاب فقط): lat/lng/at بلا أي بيانات شخصية
      try{ if(d.isOnline===true&&d.location&&d.verificationStatus==="approved"){ const now=Date.now(); if(now-live.current.t>15000){ live.current={t:now,on:true}; setDoc(doc(db,"driver_locs",uid),{lat:d.location.lat,lng:d.location.lng,at:now}).catch(()=>{}); } } else if(live.current.on){ live.current.on=false; deleteDoc(doc(db,"driver_locs",uid)).catch(()=>{}); } }catch(e){}
    }else{setStatus("none");setData(null);}setLoading(false);},()=>{setStatus("none");setLoading(false);});
    return()=>u();
  },[uid]);
  return{status,data,loading};
}

function PendingView({onLogout,onSwitchRole}) {
  return (
    <div style={{ minHeight:"100vh",background:C.bg,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir(),display:"flex",alignItems:"center",justifyContent:"center",padding:24 }}>
      <div style={{ background:C.card,borderRadius:24,padding:40,textAlign:"center",maxWidth:360,width:"100%",border:`1px solid ${C.border}` }}>
        <img src="/logo192.png" alt="" style={{ width:80,height:80,objectFit:"contain",marginBottom:16 }} onError={e=>e.target.style.display="none"} />
        <div style={{ fontSize:72,marginBottom:16 }}>⏳</div>
        <div style={{ fontWeight:900,fontSize:22,color:C.text,marginBottom:12 }}>{tt("طلبك قيد المراجعة")}</div>
        <div style={{ fontSize:14,color:C.textMuted,lineHeight:1.8,marginBottom:20 }}>{tt("تم إرسال بياناتك للأدمن.")}<br/>{tt("عادةً")} <span style={{ color:C.orange,fontWeight:700 }}>{tt("24-48 ساعة")}</span></div>
        {onSwitchRole&&<button onClick={()=>onSwitchRole("passenger")} style={{ background:C.green,border:"none",borderRadius:12,padding:"12px 22px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:14,marginBottom:10,display:"block",marginInline:"auto" }}>{tt("🧍 استعمل حساب الراكب أثناء المراجعة")}</button>}
        <button onClick={onLogout} style={{ background:"none",border:`1px solid ${C.border}`,borderRadius:10,padding:"10px 20px",color:C.textMuted,fontFamily:"inherit",cursor:"pointer",fontSize:13 }}>{tt("🚪 تسجيل الخروج")}</button>
      </div>
    </div>
  );
}

function RejectedView({data,onRetry}) {
  return (
    <div style={{ minHeight:"100vh",background:C.bg,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir(),display:"flex",alignItems:"center",justifyContent:"center",padding:24 }}>
      <div style={{ background:C.card,borderRadius:24,padding:32,textAlign:"center",maxWidth:360,width:"100%",border:`1px solid ${C.red}44` }}>
        <div style={{ fontSize:64,marginBottom:16 }}>❌</div>
        <div style={{ fontWeight:900,fontSize:20,color:C.red,marginBottom:12 }}>{tt("تم رفض التوثيق")}</div>
        {data?.rejectionReason&&<div style={{ background:C.redLight,borderRadius:12,padding:"14px",marginBottom:20,textAlign:"start",border:`1px solid ${C.red}44` }}><div style={{ fontSize:12,color:C.red,marginBottom:4,fontWeight:700 }}>{tt("سبب الرفض:")}</div><div style={{ fontSize:14,color:C.text }}>{data.rejectionReason}</div></div>}
        <button onClick={onRetry} style={{ width:"100%",background:`linear-gradient(135deg,${C.orange},${C.orangeDark})`,border:"none",borderRadius:14,padding:"14px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:15 }}>{tt("🔄 إعادة التوثيق")}</button>
      </div>
    </div>
  );
}

// ===== GPS MAP =====
function DriverGPSMap({ driverLocation, passengerLocation, destLocation, mode }) {
  const [directions,setDirections]=useState(null);
  const mapRef=useRef(null);
  const makeMarker=(emoji,color)=>"data:image/svg+xml;charset=UTF-8,"+encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='44' height='44'><circle cx='22' cy='22' r='20' fill='${color}' stroke='white' stroke-width='3'/><text x='22' y='29' text-anchor='middle' font-size='20'>${emoji}</text></svg>`);
  const target=mode==="pickup"?passengerLocation:destLocation;
  useEffect(()=>{ if(!driverLocation||!target||!window.google){setDirections(null);return;} new window.google.maps.DirectionsService().route({origin:driverLocation,destination:target,travelMode:"DRIVING"},(r,s)=>{if(s==="OK")setDirections(r);}); },[driverLocation,target]);
  useEffect(()=>{ if(driverLocation&&mapRef.current) mapRef.current.panTo(driverLocation); },[driverLocation]);
  return (
    <div style={{ margin:"0 20px",borderRadius:16,overflow:"hidden",border:`2px solid ${mode==="pickup"?C.orange:C.green}` }}>
      <div style={{ background:C.card,padding:"8px 14px",display:"flex",justifyContent:"space-between",alignItems:"center" }}>
        <span style={{ fontSize:13,fontWeight:700,color:C.text }}>{mode==="pickup"?tt("🗺️ التوجه نحو الراكب"):tt("🗺️ التوجه نحو الوجهة")}</span>
        {driverLocation&&target&&<span style={{ fontSize:12,color:mode==="pickup"?C.orange:C.green,fontWeight:700 }}>{getDistKm(driverLocation.lat,driverLocation.lng,target.lat,target.lng).toFixed(1)}  {tt("كم")}</span>}
      </div>
      <GoogleMap mapContainerStyle={{ width:"100%",height:"220px" }} center={driverLocation||passengerLocation||{lat:36.737,lng:3.086}} zoom={15} onLoad={m=>mapRef.current=m} options={{ disableDefaultUI:true,zoomControl:true }}>
        {driverLocation&&<Marker position={driverLocation} icon={{ url:makeMarker("🚕","#0d0b1f"),scaledSize:new window.google.maps.Size(44,44) }} />}
        {passengerLocation&&mode==="pickup"&&<Marker position={passengerLocation} icon={{ url:makeMarker("📍",C.green),scaledSize:new window.google.maps.Size(44,44) }} />}
        {destLocation&&mode==="ride"&&<Marker position={destLocation} icon={{ url:makeMarker("🏁",C.blue),scaledSize:new window.google.maps.Size(44,44) }} />}
        {directions&&<DirectionsRenderer directions={directions} options={{ polylineOptions:{ strokeColor:mode==="pickup"?C.orange:C.green,strokeWeight:5,strokeOpacity:0.85 },suppressMarkers:true }} />}
      </GoogleMap>
    </div>
  );
}

// ===== تقييم الراكب بعد الرحلة =====
// منتقي تاريخ الميلاد: يوم / شهر / سنة (أسهل وأدق من حقل التاريخ)
const BIRTH_MONTHS=["جانفي","فيفري","مارس","أفريل","ماي","جوان","جويلية","أوت","سبتمبر","أكتوبر","نوفمبر","ديسمبر"];
function BirthDatePicker({ value, onChange }) {
  const p=(value||"").split("-");
  const [y,setY]=useState(p[0]||"");
  const [m,setM]=useState(p[1]?String(parseInt(p[1],10)):"");
  const [d,setD]=useState(p[2]?String(parseInt(p[2],10)):"");
  const thisYear=new Date().getFullYear();
  const years=[]; for(let i=thisYear-16;i>=thisYear-80;i--) years.push(i);
  const maxDay=(y&&m)?new Date(Number(y),Number(m),0).getDate():31;
  const days=[]; for(let i=1;i<=maxDay;i++) days.push(i);
  const push=(ny,nm,nd)=>{
    let dd=nd; if(ny&&nm&&dd){ const mx=new Date(Number(ny),Number(nm),0).getDate(); if(Number(dd)>mx){ dd=String(mx); setD(dd); } }
    onChange(ny&&nm&&dd?`${ny}-${String(nm).padStart(2,"0")}-${String(dd).padStart(2,"0")}`:"");
  };
  const sel={ flex:1,minWidth:0,background:C.bg,border:`1px solid ${C.border}`,borderRadius:12,padding:"13px 8px",fontFamily:"inherit",fontSize:15,fontWeight:700,color:C.text,outline:"none",textAlign:"center",textAlignLast:"center" };
  return (
    <div style={{ display:"flex",gap:8,direction:dir() }}>
      <select value={d} onChange={e=>{ setD(e.target.value); push(y,m,e.target.value); }} style={{ ...sel,flex:0.8 }}>
        <option value="">{tt("اليوم")}</option>{days.map(x=><option key={x} value={x}>{x}</option>)}
      </select>
      <select value={m} onChange={e=>{ setM(e.target.value); push(y,e.target.value,d); }} style={{ ...sel,flex:1.3 }}>
        <option value="">{tt("الشهر")}</option>{BIRTH_MONTHS.map((n,i)=><option key={n} value={i+1}>{dv(n)}</option>)}
      </select>
      <select value={y} onChange={e=>{ setY(e.target.value); push(e.target.value,m,d); }} style={{ ...sel,flex:1 }}>
        <option value="">{tt("السنة")}</option>{years.map(x=><option key={x} value={x}>{x}</option>)}
      </select>
    </div>
  );
}

function RatePassengerModal({ booking, onDone }) {
  const [stars,setStars]=useState(0);
  const [comment,setComment]=useState("");
  const [tags,setTags]=useState([]);
  const [saving,setSaving]=useState(false);
  useEffect(()=>{ setTags([]); },[stars>=4]);
  useEffect(()=>{ const tm=setTimeout(()=>onDone(),15*60*1000); return()=>clearTimeout(tm); },[]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit=async(skip=false)=>{
    setSaving(true);
    try {
      if(!skip && stars>0 && booking?.passengerId){
        await addDoc(collection(db,"ratings"),{ type:"driver_to_passenger", targetId:booking.passengerId, driverId:booking.driverId, bookingId:booking.id, rating:stars, tags, comment:comment||null, createdAt:serverTimestamp() });
        // متوسط تقييم الراكب يُحسب في الخادم (onNewRating)
      }
    } catch(e){}
    setSaving(false);
    onDone();
  };
  return (
    <div style={{ position:"fixed",inset:0,background:"rgba(0,0,0,0.7)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:2000,backdropFilter:"blur(4px)",padding:20 }}>
      <div style={{ background:C.card,borderRadius:24,padding:28,width:"100%",maxWidth:380,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir(),border:`1px solid ${C.border}`,textAlign:"center" }}>
        <div style={{ fontSize:48,marginBottom:8 }}>🏁</div>
        <div style={{ fontWeight:900,fontSize:18,color:C.text,marginBottom:4 }}>{tt("قيّم الراكب")}</div>
        <div style={{ fontSize:13,color:C.textMuted,marginBottom:20 }}>{booking?.passengerName||tt("الراكب")}</div>
        <div style={{ display:"flex",justifyContent:"center",gap:8,marginBottom:18,direction:"ltr" }}>
          {[1,2,3,4,5].map(n=>(
            <span key={n} onClick={()=>setStars(n)} style={{ fontSize:32,cursor:"pointer",opacity:n<=stars?1:0.25 }}>⭐</span>
          ))}
        </div>
        <TagPicker kind="passenger" stars={stars} value={tags} onChange={setTags} lang={dl()} dark />
        <textarea value={comment} onChange={e=>setComment(e.target.value)} placeholder={tt("ملاحظة (اختياري)")} rows={2} style={{ width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:12,padding:"10px 14px",fontFamily:"inherit",fontSize:13,color:C.text,outline:"none",resize:"none",direction:dir(),marginBottom:16 }} />
        <div style={{ display:"flex",gap:10 }}>
          <button onClick={()=>submit(true)} disabled={saving} style={{ flex:1,background:C.border,border:"none",borderRadius:14,padding:14,color:C.text,fontFamily:"inherit",fontWeight:600,cursor:"pointer" }}>{tt("تخطّي")}</button>
          <button onClick={()=>submit(false)} disabled={saving||stars===0} style={{ flex:2,background:stars>0?`linear-gradient(135deg,${C.green},${C.greenDark})`:C.border,border:"none",borderRadius:14,padding:14,color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:stars>0?"pointer":"default" }}>
            {saving?tt("جارٍ الحفظ..."):tt("✅ إرسال التقييم")}
          </button>
        </div>
      </div>
    </div>
  );
}

// ===== TOAST بسيط للإشعارات =====
function DriverNotificationToast({ notification, onClose }) {
  useEffect(()=>{ const t=setTimeout(onClose,6000); return()=>clearTimeout(t); },[notification]);
  if(!notification) return null;
  return (
    <div onClick={onClose} style={{ position:"fixed",top:12,left:12,right:12,zIndex:5000,background:C.card,border:`1px solid ${C.green}`,borderRadius:16,padding:"14px 16px",boxShadow:"0 8px 24px rgba(0,0,0,0.4)",cursor:"pointer",fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir() }}>
      <div style={{ fontWeight:800,fontSize:14,color:C.text,marginBottom:2 }}>{notification.title}</div>
      <div style={{ fontSize:13,color:C.textMuted }}>{notification.body}</div>
    </div>
  );
}

// ===== MAIN DASHBOARD =====
// ===== محفظة السائق: النقاط + كود الدعوة + المستوى =====
function DriverWalletScreen({ uid, driverData, onBack, onOpenEarnings }) {
  const [code,setCode]=useState(driverData?.referralCode||"");
  const [log,setLog]=useState([]);
  const points=driverData?.points||0;
  const count=driverData?.referralCount||0;
  useEffect(()=>{
    if(code||!uid) return;
    const c=`BRQ${uid.substring(0,6).toUpperCase()}`;
    setCode(c);
    updateDoc(doc(db,"drivers",uid),{referralCode:c}).catch(()=>{});
  },[uid]);
  useEffect(()=>{
    (async()=>{
      try {
        const snap=await getDocs(query(collection(db,"point_transactions"),where("uid","==",uid),limit(30)));
        const rows=snap.docs.map(d=>({id:d.id,...d.data()}));
        rows.sort((a,b)=>(b.createdAt?.seconds||0)-(a.createdAt?.seconds||0));
        setLog(rows);
      } catch(e){ console.log("point log:",e); }
    })();
  },[uid]);
  const reasonLabel={ referral:tt("👥 دعوة صديق"), bonus:tt("🎁 مكافأة مستوى"), welcome:tt("🎉 هدية التسجيل بكود دعوة"), mission:tt("🎯 مكافأة مهمة") };
  return (
    <div style={{ minHeight:"100vh",background:C.bg,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir(),paddingBottom:40 }}>
      <div style={{ display:"flex",alignItems:"center",padding:"48px 20px 16px",gap:12 }}>
        <button onClick={onBack} style={{ width:42,height:42,borderRadius:"50%",background:C.card,border:`1px solid ${C.border}`,color:C.text,cursor:"pointer",fontSize:18 }}>→</button>
        <div style={{ fontWeight:800,fontSize:18,color:C.text }}>{tt("💰 المحفظة والإحالة")}</div>
      </div>

      {driverData?.founder&&<div style={{ marginBottom:10 }}><FounderBadge lang={dl()} no={driverData.founderNo} /></div>}
      <MoneyWallet uid={uid} C={C} lang={dl()} />

      <div style={{ margin:"0 20px 14px",background:`linear-gradient(135deg,${C.greenLight},${C.card})`,border:`1px solid ${C.border}`,borderRadius:24,padding:24,position:"relative",overflow:"hidden" }}>
        <div style={{ position:"absolute",top:-24,left:-24,width:120,height:120,borderRadius:"50%",background:(C.green+"33") }} />
        <div style={{ fontSize:13,color:C.textMuted,marginBottom:4 }}>{tt("نقاطك المتراكمة")}</div>
        <div style={{ fontSize:48,fontWeight:900,color:C.green }}>⭐ {points}</div>
        <div style={{ display:"flex",gap:18,marginTop:14 }}>
          <div><div style={{ fontSize:20,fontWeight:900,color:"#fff" }}>{count}</div><div style={{ fontSize:11,color:C.textMuted }}>{tt("دعوة ناجحة")}</div></div>
          <div style={{ width:1,background:"#ffffff22" }} />
          <div><div style={{ fontSize:20,fontWeight:900,color:"#fff" }}>{driverData?.totalRides||0}</div><div style={{ fontSize:11,color:C.textMuted }}>{tt("رحلة")}</div></div>
        </div>
      </div>

      <div style={{ margin:"0 20px 14px",background:C.card,border:`1px solid ${C.border}`,borderRadius:20,padding:20 }}>
        <div style={{ fontWeight:800,fontSize:15,color:C.text,marginBottom:4 }}>{tt("🎁 ادعُ أصدقاءك واكسب نقاطاً")}</div>
        <div style={{ fontSize:13,color:C.textMuted,marginBottom:14 }}>{tt("كلما دعوت عدداً أكبر ارتفع مستواك وزادت نقاط كل دعوة.")}</div>
        <div style={{ background:(C.green+"18"),border:`2px dashed ${C.green}`,borderRadius:16,padding:"14px 20px",textAlign:"center",marginBottom:16 }}>
          <div style={{ fontSize:12,color:C.textMuted,fontWeight:600,marginBottom:4 }}>{tt("كود الإحالة الخاص بك")}</div>
          <div style={{ fontSize:28,fontWeight:900,color:"#fff",letterSpacing:4 }}>{code||"—"}</div>
        </div>
        {code&&<ShareButton code={code} lang={dl()} accent={C.green} labelColor={C.textMuted} />}
      </div>

      <div style={{ margin:"0 20px 14px" }}>
        <TierProgress count={count} lang={dl()} dark />
      </div>

      <div style={{ margin:"0 20px 14px" }}>
        <button onClick={onOpenEarnings} style={{ width:"100%",background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"16px 20px",color:C.text,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14,display:"flex",alignItems:"center",gap:12,textAlign:"start" }}>
          <span style={{ fontSize:22 }}>📊</span>
          <div style={{ flex:1 }}><div>{tt("الإيرادات والرحلات")}</div><div style={{ fontSize:12,color:C.textMuted,marginTop:2 }}>{tt("أرباحك من الرحلات بالفترات")}</div></div>
          <span style={{ color:C.textMuted }}>{arrow()}</span>
        </button>
      </div>

      <div style={{ margin:"0 20px" }}>
        <div style={{ fontWeight:800,fontSize:15,color:C.text,marginBottom:10 }}>{tt("سجل النقاط")}</div>
        {log.length===0&&<div style={{ textAlign:"center",padding:"24px 0",color:C.textMuted,fontSize:13 }}>{tt("لا توجد حركات بعد — شارك كودك لتبدأ")}</div>}
        {log.map(r=>(
          <div key={r.id} style={{ background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:"12px 14px",marginBottom:8,display:"flex",alignItems:"center",justifyContent:"space-between" }}>
            <div>
              <div style={{ fontSize:13,color:C.text,fontWeight:600 }}>{reasonLabel[r.type]||tt("نقاط")}</div>
              <div style={{ fontSize:11,color:C.textMuted,marginTop:2 }}>{r.createdAt?.toDate?.()?.toLocaleDateString(loc())||""}</div>
            </div>
            <div style={{ fontSize:16,fontWeight:900,color:C.green }}>+{r.points}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function DriverDashboard({ user, onLogout, onSwitchRole, lang: langProp, setLang }) {
  if(langProp) setDL(langProp);
  usePricing();
  const {isLoaded}=useJsApiLoader({googleMapsApiKey:process.env.REACT_APP_GOOGLE_MAPS_KEY||"",libraries:LIBRARIES,language:MAPS_LANG,region:"DZ"});
  const {status,data,loading}=useDriverStatus(user?.uid);
  const regions=useRegions();
  const regionOff=!!(regions.restrict&&codeOfLabel(data?.wilaya)&&!isEnabled(regions,codeOfLabel(data?.wilaya)));
  const [passengerPrefill,setPassengerPrefill]=useState(null);
  const [prefillLoading,setPrefillLoading]=useState(true);
  useEffect(()=>{
    if(status!=="none"||!user?.uid){ setPrefillLoading(false); return; }
    (async()=>{
      try {
        const pSnap = await getDoc(doc(db,"passengers",user.uid));
        if(pSnap.exists()){
          const pd = pSnap.data();
          const nameParts = (pd.name||"").trim().split(/\s+/);
          setPassengerPrefill({ gender:pd.gender||"", firstName:nameParts[0]||"", lastName:nameParts.slice(1).join(" ")||"", birthDate:pd.birthDate||"" });
        }
      } catch(e){}
      setPrefillLoading(false);
    })();
  },[status,user?.uid]);
  const [online,setOnline]=useState(false);
  const [tab,setTab]=useState("home");
  const [rawBookings,setBookings]=useState([]);
  const [acceptedBooking,setAcceptedBooking]=useState(null);
  const acceptedRef=useRef(null); acceptedRef.current=acceptedBooking;
  const [driverScreen,setDriverScreen]=useState("dashboard");
  const [driverLocation,setDriverLocation]=useState(null);
  const driverLocRef=useRef(null); driverLocRef.current=driverLocation;
  const [nearTick,setNearTick]=useState(0);
  useEffect(()=>{ const t=setInterval(()=>setNearTick(x=>x+1),15000); return()=>clearInterval(t); },[]);
  const bookings=acceptedBooking?[]:rawBookings.filter(b=>isNearReq(b,driverLocation)); // الطلبات القريبة فقط، ولا طلبات جديدة أثناء رحلة جارية
  void nearTick;
  const [showReport,setShowReport]=useState(false);
  const [showSessionAlert,setShowSessionAlert]=useState(false);
  const [showReset,setShowReset]=useState(false);
  const [showChangeVehicle,setShowChangeVehicle]=useState(false);
  const [showChat,setShowChat]=useState(false);
  const [showEarnings,setShowEarnings]=useState(false);
  const [showWallet,setShowWallet]=useState(false);
  const [showSubscription,setShowSubscription]=useState(false);
  const [showRatePassenger,setShowRatePassenger]=useState(false);
  const [fcmToast,setFcmToast]=useState(null);
  const watchIdRef=useRef(null);
  const knownBookingIdsRef=useRef(new Set());
  const [bookingsError,setBookingsError]=useState("");

  // شبكة أمان: تفعيل الصوت عند أول لمسة على الصفحة أياً كانت (لأن السائق غالباً
  // يصبح متصلاً تلقائياً دون الضغط على أي زر، فقد لا يمر أبداً عبر toggleOnline)
  useEffect(()=>{
    const handler = ()=>{ unlockAudio(); };
    document.addEventListener("click", handler, { once:true });
    document.addEventListener("touchstart", handler, { once:true });
    return ()=>{ document.removeEventListener("click", handler); document.removeEventListener("touchstart", handler); };
  },[]);

  // تسجيل التوكن لاستقبال إشعارات Push (طلب جديد، رسالة، إلخ)
  useEffect(()=>{
    if(!user?.uid||status!=="approved") return;
    (async()=>{
      try {
        const fcmToken = await requestNotificationPermission();
        if(fcmToken) await setDoc(doc(db,"drivers",user.uid),{fcmToken},{merge:true});
      } catch(e){}
    })();
    const unsub = onForegroundMessage(msg=>{ if(msg.data?.type==="new_message"){ playPing(); return; } alertNewBooking(); setFcmToast({title:msg.notification?.title,body:msg.notification?.body}); });
    return()=>{ if(unsub) unsub(); };
  },[user?.uid,status]);

  // Session management للسائق
  useEffect(()=>{
    if(!user?.uid||status!=="approved") return;
    const initSession = async () => {
      let sessionId = localStorage.getItem(SESSION_KEY);
      if (!sessionId) {
        sessionId = generateSessionId();
        localStorage.setItem(SESSION_KEY, sessionId);
      }
      try {
        await setDoc(doc(db,"drivers",user.uid),{ activeSession:sessionId, lastSeen:serverTimestamp() },{ merge:true });
      } catch(e) {}
    };
    initSession();

    // مراقبة الجلسة للسائق
    const sessionUnsub = onSnapshot(doc(db,"drivers",user.uid), snap=>{
      if (!snap.exists()) return;
      const savedSession = localStorage.getItem(SESSION_KEY);
      const activeSession = snap.data()?.activeSession;
      if (activeSession && savedSession && activeSession !== savedSession) {
        setShowSessionAlert(true);
      }
    });
    return()=>sessionUnsub();
  },[user?.uid,status]);

  // تفعيل الاتصال تلقائياً
  useEffect(()=>{
    if(status!=="approved"||!user?.uid||regionOff) return;
    const goOnline=async()=>{
      setOnline(true);
      navigator.geolocation?.getCurrentPosition(async pos=>{
        const loc={lat:pos.coords.latitude,lng:pos.coords.longitude};
        setDriverLocation(loc);
        try { await setDoc(doc(db,"drivers",user.uid),{isOnline:true,location:loc},{merge:true}); } catch(e){}
      });
    };
    goOnline();
    return()=>{ if(user?.uid){ setDoc(doc(db,"drivers",user.uid),{isOnline:false,location:null},{merge:true}).catch(()=>{}); deleteDoc(doc(db,"driver_locs",user.uid)).catch(()=>{}); } };
  },[status,user?.uid,regionOff]);

  // استعادة الرحلة الجارية إذا كانت موجودة (مثلاً بعد الرجوع من تطبيق خرائط خارجي أدى لإغلاق التطبيق)
  useEffect(()=>{
    if(status!=="approved"||!user?.uid) return;
    const restoreActiveTrip = async () => {
      try {
        const q = query(collection(db,"bookings"), where("driverId","==",user.uid), where("status","in",["accepted","arrived"]), limit(1));
        const snap = await getDocs(q);
        if(!snap.empty){
          const b = { id: snap.docs[0].id, ...snap.docs[0].data() };
          setAcceptedBooking(b);
          setDriverScreen(b.status==="arrived"?"ride":"pickup");
          startTracking(b.id);
        }
      } catch(e) {}
    };
    restoreActiveTrip();
  },[status,user?.uid]);

  const writeLocRef=useRef({t:0,lat:0,lng:0});
  const startTracking=(bookingId)=>{
    if(!navigator.geolocation) return;
    watchIdRef.current=navigator.geolocation.watchPosition(async pos=>{
      const loc={lat:pos.coords.latitude,lng:pos.coords.longitude};
      setDriverLocation(loc);
      // توفير كتابات Firestore: لا أكثر من مرة كل 4 ثوانٍ إلا عند تحرك > 15 م
      const W=writeLocRef.current, nowT=Date.now();
      if(nowT-W.t<4000&&getDistKm(W.lat,W.lng,loc.lat,loc.lng)<0.015) return;
      writeLocRef.current={t:nowT,lat:loc.lat,lng:loc.lng};
      try { await updateDoc(doc(db,"bookings",bookingId),{driverCurrentLocation:loc,driverLocationUpdatedAt:serverTimestamp()}); await setDoc(doc(db,"drivers",user.uid),{location:loc},{merge:true}); } catch(e){}
    },err=>console.log("GPS:",err),{enableHighAccuracy:true,maximumAge:2000,timeout:5000});
  };
  // تتبّع موقع السائق باستمرار وهو متصل (يُحدّث فلترة الطلبات وتوزيعها من الخادم)
  const idleWriteRef=useRef({t:0,lat:0,lng:0});
  useEffect(()=>{
    if(!online||!user?.uid||acceptedBooking||!navigator.geolocation) return;
    const w=navigator.geolocation.watchPosition(pos=>{
      const loc={lat:pos.coords.latitude,lng:pos.coords.longitude}; setDriverLocation(loc);
      const W=idleWriteRef.current, now=Date.now();
      if(now-W.t<30000&&getDistKm(W.lat,W.lng,loc.lat,loc.lng)<0.1) return;
      idleWriteRef.current={t:now,lat:loc.lat,lng:loc.lng};
      setDoc(doc(db,"drivers",user.uid),{location:loc,isOnline:true},{merge:true}).catch(()=>{});
    },()=>{},{enableHighAccuracy:true,maximumAge:10000,timeout:20000});
    return()=>navigator.geolocation.clearWatch(w);
  },[online,user?.uid,!!acceptedBooking]); // eslint-disable-line react-hooks/exhaustive-deps
  // الخصوصية: يُتتبَّع السائق فقط أثناء عمله. إن بقي التطبيق في الخلفية 10 دقائق بلا رحلة → نوقف الاتصال والتتبع تلقائياً
  const bgTimerRef=useRef(null);
  useEffect(()=>{
    if(!online||!user?.uid) return;
    const onVis=()=>{
      if(document.visibilityState==="hidden"){
        if(acceptedBooking) return;
        clearTimeout(bgTimerRef.current);
        bgTimerRef.current=setTimeout(()=>{
          setOnline(false);
          setDoc(doc(db,"drivers",user.uid),{isOnline:false,location:null},{merge:true}).catch(()=>{});
          deleteDoc(doc(db,"driver_locs",user.uid)).catch(()=>{});
        },10*60*1000);
      } else { clearTimeout(bgTimerRef.current); }
    };
    document.addEventListener("visibilitychange",onVis);
    return()=>{ document.removeEventListener("visibilitychange",onVis); clearTimeout(bgTimerRef.current); };
  },[online,user?.uid,!!acceptedBooking]); // eslint-disable-line react-hooks/exhaustive-deps
  // علامة "مشغول": السائق في رحلة فلا تصله طلبات جديدة (الرحلات التشاركية مستثناة)
  const busyFlagRef=useRef(false);
  useEffect(()=>{
    if(!user?.uid) return; const busy=!!acceptedBooking?.id; if(busy===busyFlagRef.current) return; busyFlagRef.current=busy;
    setDoc(doc(db,"drivers",user.uid),{busy,busyAt:busy?Date.now():0},{merge:true}).catch(()=>{});
  },[acceptedBooking?.id,user?.uid]);
  const stopTracking=()=>{ if(watchIdRef.current){navigator.geolocation.clearWatch(watchIdRef.current);watchIdRef.current=null;} };

  const toggleOnline=async()=>{
    unlockAudio();
    if(!online&&regionOff) return;
    const n=!online; setOnline(n);
    try { navigator.geolocation?.getCurrentPosition(async pos=>{ const loc={lat:pos.coords.latitude,lng:pos.coords.longitude};if(n)setDriverLocation(loc);await setDoc(doc(db,"drivers",user.uid),{isOnline:n,location:n?loc:null},{merge:true}); },async()=>{ await setDoc(doc(db,"drivers",user.uid),{isOnline:n},{merge:true}); }); } catch(e){}
  };

  useEffect(()=>{
    if(!online||!user?.uid){setBookings([]);knownBookingIdsRef.current=new Set();return;}
    // ملاحظة: تعمّدنا عدم استخدام orderBy هنا رغم الحاجة لترتيب النتائج،
    // لأن ذلك يتطلب فهرسًا مركّبًا (composite index) في Firestore — وإن لم
    // يُنشأ هذا الفهرس، تفشل onSnapshot بصمت ولا تظهر أي طلبات للسائق إطلاقًا
    // (وهذا بالضبط كان يسبب عدم ظهور الطلبات رغم وصول الإشعار). الترتيب الآن يتم يدويًا بعد الجلب.
    const q=query(collection(db,"bookings"),where("status","==","pending"),limit(100));
    const u=onSnapshot(q,snap=>{
      setBookingsError("");
      const now=Date.now();
      const fresh=snap.docs.map(d=>({id:d.id,...d.data()}))
        .filter(b=>b.status==="pending"&&(now-(b.createdAt?.toMillis?.())||0)<10*60*1000)
        .sort((a,b)=>(b.createdAt?.toMillis?.()||0)-(a.createdAt?.toMillis?.()||0));
      const nearFresh=fresh.filter(b=>isNearReq(b,driverLocRef.current));
      const freshIds=new Set(nearFresh.map(b=>b.id));
      const isNew=nearFresh.some(b=>!knownBookingIdsRef.current.has(b.id));
      if(isNew && knownBookingIdsRef.current.size>0 && !acceptedRef.current) alertNewBooking(); // لا ننبّه عند أول تحميل، ولا لطلب بعيد
      knownBookingIdsRef.current=freshIds;
      setBookings(fresh);
    }, err=>{
      console.error("bookings onSnapshot error:", err);
      setBookingsError(err.code==="permission-denied"?tt("🔒 قواعد Firestore ترفض قراءة الطلبات"):tt("⚠️ تعذر تحميل الطلبات: ")+(err.message||err.code));
    });
    return()=>u();
  },[online,user?.uid]);

  // رنين متكرر طالما توجد طلبات معلّقة ولم يقبل السائق أحدها؛ ويبقى الشاشة مضاءة أثناء الاتصال
  useEffect(()=>{
    if(!online||acceptedBooking||bookings.length===0) return;
    const t=setInterval(alertNewBooking,3500);
    return()=>clearInterval(t);
  },[online,!!acceptedBooking,bookings.length>0]);
  useEffect(()=>{
    if(!online||!navigator.wakeLock) return;
    let lock=null, dead=false;
    const get=async()=>{ try{ lock=await navigator.wakeLock.request("screen"); }catch(e){} };
    get();
    const vis=()=>{ if(document.visibilityState==="visible"&&!dead) get(); };
    document.addEventListener("visibilitychange",vis);
    return()=>{ dead=true; document.removeEventListener("visibilitychange",vis); try{lock?.release();}catch(e){} };
  },[online]);
  const [showMissions,setShowMissions]=useState(false);
  const [showDemand,setShowDemand]=useState(false);
  const [showShared,setShowShared]=useState(false);
  // حفظ الشاشة الفرعية الحالية (محفظة/أرباح/مهام...) لتبقى بعد تحديث الصفحة
  useEffect(()=>{ try{ const v=sessionStorage.getItem("taxidz_dview"); if(v==="wallet")setShowWallet(true); else if(v==="earnings")setShowEarnings(true); else if(v==="missions")setShowMissions(true); else if(v==="shared")setShowShared(true); else if(v==="demand")setShowDemand(true); else if(v==="subscription")setShowSubscription(true); }catch(e){} },[]);
  useEffect(()=>{ try{ const v=showWallet?"wallet":showEarnings?"earnings":showMissions?"missions":showShared?"shared":showDemand?"demand":showSubscription?"subscription":""; if(v) sessionStorage.setItem("taxidz_dview",v); else sessionStorage.removeItem("taxidz_dview"); }catch(e){} },[showWallet,showEarnings,showMissions,showShared,showDemand,showSubscription]);
  const [showCodeGate,setShowCodeGate]=useState(false);
  const chatAlert=useChatAlert({ bookingId:acceptedBooking?.id, userId:user?.uid, open:showChat });
  const block=useAccountBlock("drivers",user?.uid);
  const kicked=useSingleSession(user?.uid);
  useEffect(()=>{ if(block.blocked&&user?.uid) setDoc(doc(db,"drivers",user.uid),{isOnline:false},{merge:true}).catch(()=>{}); },[block.blocked]);
  const verifyCode=async(code)=>{ const f=httpsCallable(cloudFunctions,"verifyRideCode"); await f({bookingId:acceptedBooking.id,code}); setShowCodeGate(false); setDriverScreen("ride"); };
  const startRide=async(skipped)=>{ const sk=skipped===true; setShowCodeGate(false); if(acceptedBooking?.id){ try{ await updateDoc(doc(db,"bookings",acceptedBooking.id),{status:"arrived",arrivedAt:serverTimestamp(),codeVerified:!sk,...(sk?{codeSkipped:true}:{})}); }catch(e){} } setDriverScreen("ride"); };
  // عروض السعر المضاد: أرقام الحجوزات التي عرضتُ عليها سعراً (وانتهاء كل عرض)
  const [myOffers,setMyOffers]=useState({});
  const offerIdsKey=Object.keys(myOffers).join(",");
  useEffect(()=>{
    const ids=offerIdsKey?offerIdsKey.split(","):[]; if(!ids.length||!user?.uid||acceptedRef.current) return;
    const unsubs=ids.map(id=>onSnapshot(doc(db,"bookings",id),async snap=>{
      if(!snap.exists()){ setMyOffers(p=>{const n={...p};delete n[id];return n;}); return; }
      const d=snap.data();
      if(d.driverId===user.uid&&d.status==="accepted"&&!acceptedRef.current){
        // الراكب قبل عرضي: أُكمل بيانات السائق (الهاتف واللوحة...) وأبدأ الرحلة كما في القبول المباشر
        acceptedRef.current=true;
        try{ await updateDoc(doc(db,"bookings",id),{driverInfo:{name:data?.name||"السائق",phone:data?.phone||"",carBrand:data?.carBrand||"",carModel:data?.carModel||"",carColor:data?.carColor||"",plateNumber:data?.plateNumber||"",rating:data?.rating||null,selfieUrl:data?.selfieUrl||null,carFrontUrl:data?.carFrontUrl||null,founder:data?.founder===true,uid:user.uid}}); }catch(e){}
        setAcceptedBooking({id,...d});setDriverScreen("pickup");setBookings([]);setMyOffers({});startTracking(id);
        try{ await updateDoc(doc(db,"drivers",user.uid),{totalRides:increment(1)}); }catch(e){}
      } else if(d.status!=="pending"||(d.driverId&&d.driverId!==user.uid)){
        setMyOffers(p=>{const n={...p};delete n[id];return n;});
      }
    }));
    return()=>unsubs.forEach(u=>u());
  },[offerIdsKey,user?.uid]); // eslint-disable-line react-hooks/exhaustive-deps
  const acceptBooking=async(booking)=>{
    try {
      await updateDoc(doc(db,"bookings",booking.id),{status:"accepted",driverId:user.uid,driverInfo:{name:data?.name||"السائق",phone:data?.phone||"",carBrand:data?.carBrand||"",carModel:data?.carModel||"",carColor:data?.carColor||"",plateNumber:data?.plateNumber||"",rating:data?.rating||null,selfieUrl:data?.selfieUrl||null,carFrontUrl:data?.carFrontUrl||null,uid:user.uid},acceptedAt:serverTimestamp()});
      setAcceptedBooking(booking);setDriverScreen("pickup");setBookings([]);startTracking(booking.id);
      // نقاط للسائق عند قبول الرحلة
      await updateDoc(doc(db,"drivers",user.uid),{totalRides:increment(1)});
    } catch(e){console.log(e);}
  };
  const rejectBooking=(id)=>setBookings(p=>p.filter(b=>b.id!==id));
  const sendSOS=async()=>{
    if(!window.confirm(tt("سيتم إرسال تنبيه طارئ فوري للإدارة مع موقعك الحالي. متابعة؟"))) return;
    try {
      await addDoc(collection(db,"sos_alerts"),{
        driverId:user?.uid, driverName:data?.name||"سائق", driverPhone:data?.phone||"",
        bookingId:acceptedBooking?.id||null, passengerName:acceptedBooking?.passengerName||null,
        location:driverLocation||null, createdAt:serverTimestamp(),
      });
      alert(tt("🆘 تم إرسال التنبيه للإدارة"));
    } catch(e){ alert(tt("تعذر إرسال التنبيه، حاول الاتصال مباشرة إن أمكن")); }
  };
  const finishRide=async()=>{
    stopTracking();
    if(acceptedBooking?.id){try{await updateDoc(doc(db,"bookings",acceptedBooking.id),{status:"completed",completedAt:serverTimestamp()});}catch(e){}}
    setAcceptedBooking(null);setDriverScreen("dashboard");setShowChat(false);setShowReport(false);
  };
  const endedHandledRef=useRef(false);
  const notifyDriver=(title,body)=>{ setFcmToast({title,body}); try{navigator.vibrate&&navigator.vibrate([250,120,250]);}catch(e){} };
  // وصل السائق إلى الراكب: علامة في الحجز (يراها الراكب) + إشعار للسائق
  const markArrivedPickup=async()=>{
    const b=acceptedBooking; if(!b?.id||b.pickupArrivedAt) return;
    setAcceptedBooking(x=>x?{...x,pickupArrivedAt:{local:true}}:x);
    try{ await updateDoc(doc(db,"bookings",b.id),{pickupArrivedAt:serverTimestamp()}); }catch(e){}
    notifyDriver(tt("📍 وصلت إلى الراكب"),tt("تم إبلاغ الراكب بوصولك. اطلب منه الرمز لبدء الرحلة."));
  };
  // إنهاء الرحلة: يُسجَّل الإكمال فوراً فيظهر للراكب إشعار الوصول وشاشة التقييم
  const completeTrip=async()=>{
    endedHandledRef.current=true; stopTracking();
    if(acceptedBooking?.id){ try{ await updateDoc(doc(db,"bookings",acceptedBooking.id),{status:"completed",completedAt:serverTimestamp(),completedBy:"driver"}); }catch(e){} }
    notifyDriver(tt("🏁 وصلتما إلى الوجهة"),tt("قيّم الراكب (يمكنك التخطي)"));
    setShowRatePassenger(true);
  };
  const cleanupTrip=()=>{ setShowRatePassenger(false); setAcceptedBooking(null); setDriverScreen("dashboard"); setShowChat(false); setShowReport(false); };
  // الراكب أنهى الرحلة من جهته: يظهر للسائق الإشعار وشاشة التقييم
  useEffect(()=>{
    const id=acceptedBooking?.id; if(!id) return;
    endedHandledRef.current=false;
    const u=onSnapshot(doc(db,"bookings",id),snap=>{
      if(!snap.exists()) return; const d=snap.data();
      if((d.status==="completed"||d.status==="rated")&&!endedHandledRef.current){
        endedHandledRef.current=true; stopTracking();
        notifyDriver(tt("🏁 وصلتما إلى الوجهة"),tt("قيّم الراكب (يمكنك التخطي)")); setShowRatePassenger(true);
      }
      if(d.status==="arrived"&&driverScreenRef.current==="pickup"){ setShowCodeGate(false); setDriverScreen("ride"); notifyDriver(tt("🚀 بدأت الرحلة"),tt("التوجّه نحو الوجهة")); }
      setPassLoc(d.passengerCurrentLocation||null);
    });
    return()=>u();
  },[acceptedBooking?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // مزامنة ذكية بالـGPS: السائق والراكب معاً 20 ثانية → تبدأ الرحلة / تنتهي تلقائياً
  const [passLoc,setPassLoc]=useState(null);
  const driverScreenRef=useRef("dashboard"); driverScreenRef.current=driverScreen;
  const togetherRef=useRef({k:"",t:0,lat:0,lng:0});
  const [syncTick,setSyncTick]=useState(0);
  useEffect(()=>{ if(!acceptedBooking?.id) return; const i=setInterval(()=>setSyncTick(x=>x+1),4000); return()=>clearInterval(i); },[acceptedBooking?.id]);
  useEffect(()=>{
    const b=acceptedBooking, T=togetherRef.current, reset=()=>{ togetherRef.current={k:"",t:0,lat:0,lng:0}; };
    if(!b?.id||!driverLocation||!passLoc||!passLoc.t||Math.abs(Date.now()-passLoc.t)>60000){ reset(); return; }
    const together=getDistKm(driverLocation.lat,driverLocation.lng,passLoc.lat,passLoc.lng)<0.06;
    let key="";
    if(driverScreen==="pickup"&&!showCodeGate&&together) key="start";
    else if(driverScreen==="ride"&&together&&b.destLat!=null&&getDistKm(driverLocation.lat,driverLocation.lng,b.destLat,b.destLng)<0.1) key="end";
    if(!key){ reset(); return; }
    const now=Date.now();
    if(T.k!==key){ togetherRef.current={k:key,t:now,lat:driverLocation.lat,lng:driverLocation.lng}; return; }
    if(now-T.t<20000) return;
    // للبدء: يجب أن يكونا متحركين معاً (لا مجرد واقفين عند نقطة الانطلاق)
    if(key==="start"&&getDistKm(T.lat,T.lng,driverLocation.lat,driverLocation.lng)<0.03) return;
    reset();
    if(key==="start") startRide(true); else completeTrip();
  },[driverLocation,passLoc,driverScreen,acceptedBooking?.id,showCodeGate,syncTick]); // eslint-disable-line react-hooks/exhaustive-deps
  // اكتشاف الوصول تلقائياً عبر GPS (60 م من الراكب، 100 م من الوجهة)
  useEffect(()=>{
    const b=acceptedBooking; if(!b?.id||!driverLocation) return;
    if(driverScreen==="pickup"&&!b.pickupArrivedAt&&b.originLat!=null&&getDistKm(driverLocation.lat,driverLocation.lng,b.originLat,b.originLng)<0.06){ markArrivedPickup(); }
    if(driverScreen==="ride"&&!b.destNearAt&&b.destLat!=null&&getDistKm(driverLocation.lat,driverLocation.lng,b.destLat,b.destLng)<0.1){
      setAcceptedBooking(x=>x?{...x,destNearAt:{local:true}}:x);
      updateDoc(doc(db,"bookings",b.id),{destNearAt:serverTimestamp()}).catch(()=>{});
      notifyDriver(tt("📍 اقتربت من الوجهة"),tt("عند الوصول اضغط «إنهاء الرحلة»"));
    }
  },[driverLocation,driverScreen,acceptedBooking?.id,acceptedBooking?.pickupArrivedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const handleRetry=async()=>{try{await setDoc(doc(db,"drivers",user.uid),{verificationStatus:"none",submittedAt:null,rejectionReason:null},{merge:true});}catch(e){}};

  if(loading) return <div style={{ minHeight:"100vh",background:C.bg,display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif" }}><div style={{ textAlign:"center" }}><img src="/logo192.png" alt="" style={{ width:80,height:80,objectFit:"contain",marginBottom:16 }} onError={e=>e.target.style.display="none"} /><div style={{ color:C.textMuted,fontSize:14 }}>{tt("جارٍ التحقق...")}</div></div></div>;
  if(status==="none"&&prefillLoading) return <div style={{ minHeight:"100vh",background:C.bg,display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif" }}><div style={{ textAlign:"center" }}><img src="/logo192.png" alt="" style={{ width:80,height:80,objectFit:"contain",marginBottom:16 }} onError={e=>e.target.style.display="none"} /><div style={{ color:C.textMuted,fontSize:14 }}>{tt("جارٍ التحقق...")}</div></div></div>;
  if(status==="none") return <DriverVerificationForm uid={user?.uid} userEmail={user?.email} existingData={passengerPrefill} onDone={()=>{}} isUpdate={false} onSwitchRole={onSwitchRole} />;
  if(status==="rejected") return <RejectedView data={data} onRetry={handleRetry} />;
  if(status==="pending") return <PendingView onLogout={onLogout} onSwitchRole={onSwitchRole} />;
  if(showChangeVehicle) return <DriverVerificationForm uid={user?.uid} userEmail={user?.email} existingData={data} onDone={()=>setShowChangeVehicle(false)} isUpdate={true} />;
  if(kicked) return <KickedScreen onLogout={onLogout} lang={dl()} />;
  if(block.blocked) return <AccountBlockedScreen info={block} onLogout={onLogout} lang={dl()} />;
  if(showWallet) return <DriverWalletScreen uid={user?.uid} driverData={data} onBack={()=>setShowWallet(false)} onOpenEarnings={()=>{setShowWallet(false);setShowEarnings(true);}} />;
  if(showEarnings) return <EarningsPro C={C} uid={user?.uid} driverData={data} onBack={()=>setShowEarnings(false)} />;
  if(showMissions) return <MissionsScreen C={C} uid={user?.uid} onBack={()=>setShowMissions(false)} />;
  if(showShared) return <DriverSharedHub user={user} driverData={data} regions={regions} estimate={km=>calcPrice(km,"economy",Math.round(km/70*60))} onBack={()=>setShowShared(false)} />;
  if(showDemand) return <DemandMap C={C} driverLocation={driverLocation} onBack={()=>setShowDemand(false)} />;
  if(showSubscription) return <SubscriptionScreen uid={user?.uid} driverData={data} subscriptionEnabled={false} onBack={()=>setShowSubscription(false)} />;

  const passengerLoc=acceptedBooking?{lat:acceptedBooking.originLat,lng:acceptedBooking.originLng}:null;
  const destLoc=acceptedBooking?{lat:acceptedBooking.destLat,lng:acceptedBooking.destLng}:null;
  const distToTarget=driverLocation&&(driverScreen==="pickup"?passengerLoc:destLoc)?getDistKm(driverLocation.lat,driverLocation.lng,(driverScreen==="pickup"?passengerLoc:destLoc).lat,(driverScreen==="pickup"?passengerLoc:destLoc).lng):null;
  const eta=distToTarget?Math.max(1,Math.round(distToTarget/0.5)):null;

  const stats=[
    {label:tt("إجمالي الرحلات"),value:data?.totalRides||0,icon:"🚕",color:C.green},
    {label:tt("التقييم"),value:data?.rating||tt("جديد ⭐"),icon:"🏆",color:C.yellow},
    {label:tt("الطلبات الآن"),value:bookings.length,icon:"🔔",color:C.orange},
    {label:tt("النقاط"),value:data?.points||0,icon:"⭐",color:C.gold},
  ];

  return (
    <div style={{ minHeight:"100vh",background:C.bg,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir() }}>
      {showRatePassenger&&acceptedBooking&&<RatePassengerModal booking={acceptedBooking} onDone={cleanupTrip} />}
      {fcmToast&&<DriverNotificationToast notification={fcmToast} onClose={()=>setFcmToast(null)} />}
      {showChat&&acceptedBooking&&<ChatBox bookingId={acceptedBooking.id} userId={user?.uid} userName={data?.name||tt("السائق")} otherName={acceptedBooking.passengerName||tt("الراكب")} onClose={()=>setShowChat(false)} />}
      {showSessionAlert&&(
        <div style={{ position:"fixed",inset:0,background:"rgba(0,0,0,0.9)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:9999,padding:24,backdropFilter:"blur(8px)" }}>
          <div style={{ background:C.card,borderRadius:24,padding:28,width:"100%",maxWidth:380,fontFamily:"'IBM Plex Sans Arabic',Cairo,sans-serif",direction:dir(),border:`1px solid ${C.red}44` }}>
            <div style={{ textAlign:"center",marginBottom:20 }}>
              <div style={{ fontSize:56,marginBottom:12 }}>🔐</div>
              <div style={{ fontWeight:900,fontSize:20,color:C.text,marginBottom:8 }}>{tt("حسابك مفتوح في جهاز آخر!")}</div>
              <div style={{ fontSize:13,color:C.textMuted,lineHeight:1.7 }}>{tt("تم اكتشاف أن حسابك مفتوح في جهاز آخر. هل تريد إغلاق الجهاز الآخر والمتابعة هنا؟")}</div>
            </div>
            <div style={{ background:C.redLight,borderRadius:14,padding:"12px 16px",marginBottom:20,border:`1px solid ${C.red}44` }}>
              <div style={{ fontSize:12,color:C.red,fontWeight:600 }}>{tt("⚠️ إذا فقدت هاتفك — اضغط \"إغلاق الجهاز الآخر\" لحماية حسابك فوراً")}</div>
            </div>
            <div style={{ display:"flex",gap:10 }}>
              <button onClick={async()=>{
                import("firebase/auth").then(({getAuth,signOut:so})=>{ so(getAuth()).then(()=>{ localStorage.removeItem(SESSION_KEY); localStorage.removeItem("taxidz_role"); }); });
              }} style={{ flex:1,background:C.border,border:"none",borderRadius:14,padding:14,color:C.text,fontFamily:"inherit",fontWeight:600,cursor:"pointer",fontSize:13 }}>{tt("تسجيل الخروج")}</button>
              <button onClick={async()=>{
                const newId=generateSessionId();
                localStorage.setItem(SESSION_KEY,newId);
                try{await setDoc(doc(db,"drivers",user.uid),{activeSession:newId,lastSeen:serverTimestamp()},{merge:true});}catch(e){}
                setShowSessionAlert(false);
              }} style={{ flex:2,background:`linear-gradient(135deg,${C.red},#dc2626)`,border:"none",borderRadius:14,padding:14,color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:13 }}>{tt("✅ إغلاق الجهاز الآخر")}</button>
            </div>
          </div>
        </div>
      )}
      <ChatToast toast={chatAlert.toast} onOpen={()=>setShowChat(true)} onClose={chatAlert.clearToast} lang={dl()} />
      {showCodeGate&&acceptedBooking&&<RideCodeGate verify={verifyCode} passengerName={acceptedBooking.passengerName} onOk={()=>startRide()} onSkip={()=>startRide(true)} onCancel={()=>setShowCodeGate(false)} />}
      {showReport&&acceptedBooking&&<DriverReportModal targetId={acceptedBooking.passengerId} targetName={acceptedBooking.passengerName||tt("الراكب")} driverId={user?.uid} driverName={data?.name||tt("السائق")} onClose={()=>setShowReport(false)} />}
      {showReset&&<DriverPinChange uid={user?.uid} phone={data?.phone} currentPin={data?.pinCode} onClose={()=>setShowReset(false)} />}

      {/* Header */}
      <div style={{ background:C.card,padding:"48px 20px 16px",borderBottom:`1px solid ${C.border}` }}>
        <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12 }}>
          <div style={{ display:"flex",gap:12,alignItems:"center" }}>
            <div style={{ width:48,height:48,borderRadius:"50%",background:`linear-gradient(135deg,${C.orange},${C.orangeDark})`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,border:`3px solid ${C.border}`,overflow:"hidden" }}>
              {data?.selfieUrl?<img src={data.selfieUrl} alt="av" style={{ width:"100%",height:"100%",objectFit:"cover" }} />:"👨‍✈️"}
            </div>
            <div>
              <div style={{ fontSize:16,fontWeight:800,color:C.text }}>{data?.name||tt("سائق")}</div>
              <div style={{ fontSize:12,color:C.textMuted }}>{data?.carBrand} {data?.carModel} {data?.carYear}</div>
              {data?.plateNumber&&<div style={{ fontSize:11,color:C.textLight,direction:"ltr",display:"inline-block" }}>🔢 {data.plateNumber}</div>}
            </div>
          </div>
          <div onClick={toggleOnline} style={{ width:64,height:34,borderRadius:17,background:online?C.ok:C.border,position:"relative",cursor:"pointer",transition:"all 0.3s" }}>
            <div style={{ position:"absolute",top:3,right:online?3:"auto",left:online?"auto":3,width:28,height:28,borderRadius:"50%",background:C.card,transition:"all 0.3s",boxShadow:"0 2px 4px rgba(0,0,0,0.2)" }} />
          </div>
        </div>
        {online&&<div style={{ background:C.greenLight,border:`1px solid ${C.green}44`,borderRadius:14,padding:"10px 14px",fontSize:13,color:C.green,fontWeight:800,display:"flex",alignItems:"center",gap:8 }}>
          <span style={{ width:8,height:8,borderRadius:"50%",background:C.green,display:"inline-block",animation:"pulse 2s infinite" }} />{tt("🟢 متصل ·")} {bookings.length}  {tt("طلب")} <span style={{ opacity:.8,marginInlineStart:6,fontSize:11 }}>{tt("📍 موقعك مشارك أثناء الاتصال فقط")}</span>
        </div>}
        {bookingsError&&<div style={{ background:C.redLight,border:`1px solid ${C.red}44`,borderRadius:10,padding:"8px 14px",fontSize:12,color:C.red,fontWeight:700,marginTop:8 }}>{bookingsError}</div>}
      </div>

      <div style={{ paddingBottom:100 }}>
        {tab==="home"&&(<>
          <div style={{ padding:"14px 20px 0",display:"grid",gridTemplateColumns:"1fr 1fr",gap:10 }}>
            {stats.map((s,i)=>(
              <div key={i} onClick={i===0?()=>setShowEarnings(true):i===3?()=>setShowWallet(true):undefined} style={{ background:C.card,borderRadius:20,padding:16,border:"none",boxShadow:"0 2px 14px rgba(0,0,0,0.07)",cursor:(i===0||i===3)?"pointer":"default",animation:`sheetUp .45s cubic-bezier(.2,.8,.2,1) ${i*70}ms both` }}>
                <div style={{ width:40,height:40,borderRadius:12,background:`${s.color}18`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,marginBottom:10 }}>{s.icon}</div>
                <div style={{ fontSize:20,fontWeight:900,color:s.color,letterSpacing:-.3 }}>{s.value}</div>
                <div style={{ fontSize:11,color:C.textMuted,marginTop:4 }}>{s.label}</div>
              </div>
            ))}
          </div>
          {regionOff&&<div style={{ margin:"10px 20px 0",background:"#3a2b00",border:"1px solid #8a6a00",borderRadius:14,padding:"12px 14px",fontSize:13,color:"#ffd978",lineHeight:1.7 }}>{tt("🚧 التطبيق غير مفعّل بعد في ولايتك (")}{data?.wilaya}{tt("). سنعلمك فور بدء الخدمة فيها.")}</div>}
          <div style={{ padding:"10px 20px 0",display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:8 }}>
            {[["🚐",tt("تشاركية"),()=>setShowShared(true)],["🎯",tt("المهام"),()=>setShowMissions(true)],["🔥",tt("مناطق الطلب"),()=>setShowDemand(true)],["🔔",tt("اختبر الصوت"),()=>{unlockAudio();alertNewBooking();}]].map(([ic,l,f],i)=>(
              <button key={i} onClick={f} style={{ background:C.card,border:"none",boxShadow:"0 2px 14px rgba(0,0,0,0.07)",borderRadius:18,padding:"14px 4px",color:C.text,fontFamily:"inherit",fontWeight:800,fontSize:12,cursor:"pointer" }}><div style={{ fontSize:22,marginBottom:4 }}>{ic}</div>{l}</button>
            ))}
          </div>

          {/* شاشة التوجه للراكب */}
          {acceptedBooking&&driverScreen==="pickup"&&isLoaded&&(
            <div style={{ margin:"14px 0" }}>
              <DriverGPSMap driverLocation={driverLocation} passengerLocation={passengerLoc} destLocation={destLoc} mode="pickup" />
              <div style={{ margin:"10px 20px",background:C.card,borderRadius:"6px 22px 22px 22px",padding:16,border:`2px solid ${C.orange}` }}>
                <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10 }}>
                  <div style={{ fontWeight:800,fontSize:14,color:acceptedBooking.pickupArrivedAt?C.green:C.orange }}>{acceptedBooking.pickupArrivedAt?tt("✅ وصلت — الراكب يعلم بوصولك"):tt("🚶 في طريقك للراكب")}</div>
                  {eta&&<div style={{ background:`${C.orange}22`,borderRadius:20,padding:"4px 12px",fontSize:13,color:C.orange,fontWeight:700 }}>⏱ ~{eta}  {tt("دق")}</div>}
                </div>
                <div style={{ display:"flex",alignItems:"center",gap:10,fontSize:14,fontWeight:700,color:C.text,marginBottom:8 }}><Avatar src={acceptedBooking.passengerPhoto} name={acceptedBooking.passengerName||tt("راكب")} size={40} />{acceptedBooking.passengerName}</div>
                <div style={{ fontSize:12,color:C.textMuted,marginBottom:8 }}>📍 {acceptedBooking.originText}</div>
                {distToTarget&&<div style={{ background:`${C.green}22`,borderRadius:10,padding:"6px 12px",fontSize:13,color:C.green,fontWeight:700,marginBottom:10,display:"inline-block" }}>{distToTarget<1?tt("{0} م", Math.round(distToTarget*1000)):tt("{0} كم", distToTarget.toFixed(1))}  {tt("متبقية")}</div>}
                <div style={{ fontSize:12,color:C.textMuted,marginBottom:6 }}>{tt("📞 رقم الراكب:")} <b style={{ color:C.green,direction:"ltr",display:"inline-block" }}>{acceptedBooking.passengerPhone}</b></div>
                <div style={{ marginBottom:10 }}><PhoneButton phone={acceptedBooking.passengerPhone} label={tt("اتصل بالراكب")} /></div>
                {/* Chat */}
                <button onClick={()=>setShowChat(true)} style={{ width:"100%",background:C.blueLight,border:`1px solid ${C.blue}44`,borderRadius:12,padding:"10px",color:C.blue,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:13,marginBottom:8,display:"flex",alignItems:"center",justifyContent:"center",gap:8 }}>
                  <span style={{ fontSize:16 }}>💬</span>  {tt("محادثة مع الراكب")}<ChatBadge n={chatAlert.unread} />
                </button>
                <button onClick={()=>passengerLoc&&openNavigation(passengerLoc.lat,passengerLoc.lng)} style={{ width:"100%",background:`linear-gradient(135deg,#1c1a1d,#000000)`,border:"none",borderRadius:10,padding:"12px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:13,marginBottom:8,display:"flex",alignItems:"center",justifyContent:"center",gap:8 }}>
                  <span style={{ fontSize:18 }}>🗺️</span>  {tt("انطلق — Google Maps")}
                </button>
                <div style={{ display:"flex",gap:8 }}>
                  <button onClick={()=>setShowReport(true)} style={{ flex:1,background:`${C.orange}22`,border:`1px solid ${C.orange}44`,borderRadius:10,padding:"11px",color:C.orange,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:12 }}>{tt("🚨 بلّغ")}</button>
                  <button onClick={sendSOS} style={{ flex:1,background:C.redLight,border:`1px solid ${C.red}`,borderRadius:10,padding:"11px",color:C.red,fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:12 }}>🆘 SOS</button>
                  <button onClick={finishRide} style={{ flex:1,background:C.redLight,border:`1px solid ${C.red}44`,borderRadius:10,padding:"11px",color:C.red,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:12 }}>{tt("❌ إلغاء")}</button>
                  {!acceptedBooking.pickupArrivedAt
                    ? <button onClick={markArrivedPickup} style={{ flex:2,background:`linear-gradient(135deg,${C.orange},#c2410c)`,border:"none",borderRadius:10,padding:"11px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:12 }}>{tt("📍 وصلت إلى الراكب")}</button>
                    : <button onClick={()=>{ if(acceptedBooking?.rideCode||acceptedBooking?.hasRideCode) setShowCodeGate(true); else startRide(); }} style={{ flex:2,background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:10,padding:"11px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:12 }}>{(acceptedBooking?.rideCode||acceptedBooking?.hasRideCode)?tt("🔐 بدء الرحلة — رمز الراكب"):tt("🚀 بدء الرحلة")}</button>}
                </div>
              </div>
            </div>
          )}

          {/* شاشة الرحلة الجارية */}
          {acceptedBooking&&driverScreen==="ride"&&isLoaded&&(
            <div style={{ margin:"14px 0" }}>
              <DriverGPSMap driverLocation={driverLocation} passengerLocation={passengerLoc} destLocation={destLoc} mode="ride" />
              <div style={{ margin:"10px 20px",background:C.card,borderRadius:"6px 22px 22px 22px",padding:16,border:`2px solid ${C.green}` }}>
                <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12 }}>
                  <div style={{ fontWeight:800,fontSize:14,color:C.green }}>{tt("🚗 الرحلة جارية")}</div>
                  {distToTarget&&<div style={{ background:`${C.blue}22`,borderRadius:20,padding:"4px 12px",fontSize:13,color:C.blue,fontWeight:700 }}>{distToTarget<1?tt("{0} م", Math.round(distToTarget*1000)):tt("{0} كم", distToTarget.toFixed(1))}  {tt("للوجهة")}</div>}
                </div>
                <div style={{ fontSize:13,color:C.textMuted,marginBottom:12 }}>🏁 {acceptedBooking.destText}</div>
                <div style={{ display:"flex",gap:8,marginBottom:12 }}>
                  <div style={{ flex:1,background:`${C.green}22`,borderRadius:10,padding:"8px",textAlign:"center" }}><div style={{ fontSize:18,fontWeight:900,color:C.green }}>{acceptedBooking.price}  {tt("دج")}</div><div style={{ fontSize:10,color:C.textMuted }}>{tt("السعر")}</div></div>
                  <div style={{ flex:1,background:`${C.orange}22`,borderRadius:10,padding:"8px",textAlign:"center" }}><div style={{ fontSize:18,fontWeight:900,color:C.orange }}>🟢</div><div style={{ fontSize:10,color:C.textMuted }}>{tt("GPS نشط")}</div></div>
                </div>
                <div style={{ marginBottom:8 }}><PhoneButton phone={acceptedBooking.passengerPhone} label={tt("اتصل بالراكب")} /></div>
                <button onClick={()=>setShowChat(true)} style={{ width:"100%",background:C.blueLight,border:`1px solid ${C.blue}44`,borderRadius:12,padding:"10px",color:C.blue,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:13,marginBottom:8,display:"flex",alignItems:"center",justifyContent:"center",gap:8 }}>
                  <span style={{ fontSize:16 }}>💬</span>  {tt("محادثة مع الراكب")}<ChatBadge n={chatAlert.unread} />
                </button>
                <button onClick={()=>destLoc&&openNavigation(destLoc.lat,destLoc.lng)} style={{ width:"100%",background:`linear-gradient(135deg,#1c1a1d,#000000)`,border:"none",borderRadius:10,padding:"12px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:13,marginBottom:8,display:"flex",alignItems:"center",justifyContent:"center",gap:8 }}>
                  <span style={{ fontSize:18 }}>🗺️</span>  {tt("تتبع مسار الرحلة — Google Maps")}
                </button>
                <div style={{ display:"flex",gap:8 }}>
                  <button onClick={()=>setShowReport(true)} style={{ flex:1,background:`${C.orange}22`,border:`1px solid ${C.orange}44`,borderRadius:10,padding:"11px",color:C.orange,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:12 }}>{tt("🚨 بلّغ")}</button>
                  <button onClick={sendSOS} style={{ flex:1,background:C.redLight,border:`1px solid ${C.red}`,borderRadius:10,padding:"11px",color:C.red,fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:12 }}>🆘 SOS</button>
                  <button onClick={completeTrip} style={{ flex:2,background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:12,padding:"13px",color:"#fff",fontFamily:"inherit",fontWeight:800,cursor:"pointer",fontSize:14 }}>{tt("🏁 إنهاء الرحلة")}</button>
                </div>
              </div>
            </div>
          )}

          {/* الطلبات */}
          {online&&bookings.length>0&&!acceptedBooking&&(
            <div style={{ padding:"14px 20px 0" }}>
              <div style={{ fontWeight:800,fontSize:15,color:C.text,marginBottom:12 }}>{tt("🔔 طلبات جديدة (")}{bookings.length})</div>
              {[...bookings].sort((x,y)=>{ if(!driverLocation) return 0; const d=q=>q.originLat==null?1e9:getDistKm(driverLocation.lat,driverLocation.lng,q.originLat,q.originLng); return d(x)-d(y); }).map(r=>(
                <div key={r.id} style={{ background:C.card,borderRadius:22,padding:16,marginBottom:14,border:"none",boxShadow:"0 6px 24px rgba(0,0,0,0.10)",animation:"sheetUp .4s cubic-bezier(.2,.8,.2,1) both" }}>
                  <div style={{ display:"flex",justifyContent:"space-between",marginBottom:10 }}>
                    <div style={{ display:"flex",alignItems:"center",gap:10 }}>
                      <Avatar src={r.passengerPhoto} name={r.passengerName||tt("راكب")} size={44} />
                    <div>
                      <div style={{ fontWeight:700,fontSize:14,color:C.text }}>{r.passengerName||tt("راكب")}</div>
                          <div style={{ fontSize:12,color:C.textMuted,marginTop:2 }}>📍 {r.originText?.substring(0,30)}...</div>
                      <div style={{ fontSize:12,color:C.textMuted }}>🏁 {r.destText?.substring(0,30)}...</div>

                      <div style={{ fontSize:11,color:C.textMuted,marginTop:2 }}>
                        📏 {r.distanceKm?.toFixed(1)}  {tt("كم · 👥")} {r.passengers||1} {r.passengers>1?tt("ركاب"):tt("راكب")}
                        {r.luggageWeight&&` · 🧳 ${r.luggageWeight==="less25"?"<25 kg":r.luggageWeight==="25to40"?"25-40 kg":">40 kg"}`}
                      </div>
                      {r.luggageDesc&&<div style={{ fontSize:11,color:C.textMuted }}>📦 {r.luggageDesc}</div>}
                      <div style={{ fontSize:11,color:(r.originalPrice||r.price)>=calcPrice(r.distanceKm,r.rideType,r.trafficOn?r.durationMin:0,r.trafficOn?r.trafficRatio:1)?C.green:C.red,marginTop:3 }}>{tt("المعيار:")} {calcPrice(r.distanceKm,r.rideType,r.trafficOn?r.durationMin:0,r.trafficOn?r.trafficRatio:1)}  {tt("دج")} {(r.originalPrice||r.price)>=calcPrice(r.distanceKm,r.rideType,r.trafficOn?r.durationMin:0,r.trafficOn?r.trafficRatio:1)?"✅":"⚠️"}</div>
                    </div>
                    </div>
                    <div style={{ textAlign:"left" }}>
                      <div style={{ fontSize:22,fontWeight:900,color:C.orange }}>{r.price}  {tt("دج")}</div>
                      <div style={{ fontSize:11,color:C.textMuted }}>{r.distanceKm?.toFixed(1)}  {tt("كم")}</div>
                    </div>
                  </div>
                  {(()=>{
                    if(!driverLocation||r.originLat==null) return <div style={{ background:C.bg,border:`1px dashed ${C.border}`,borderRadius:12,padding:"9px 14px",marginBottom:10,fontSize:12,color:C.textMuted,textAlign:"center" }}>{tt("📍 فعّل الموقع لمعرفة بُعد الراكب عنك")}</div>;
                    const dk=getDistKm(driverLocation.lat,driverLocation.lng,r.originLat,r.originLng);
                    const txt=dk<1?tt("{0} متر", Math.max(10,Math.round(dk*1000/10)*10)):tt("{0} كم", dk.toFixed(1));
                    const col=dk<=2?C.green:dk>6?C.red:C.orange;
                    return <div style={{ background:col+"1f",border:`1px solid ${col}66`,borderRadius:12,padding:"10px 14px",marginBottom:10,fontSize:14,fontWeight:900,color:col,textAlign:"center" }}>{tt("🧍 الراكب يبعد عنك مسافة")} {txt}<span style={{ fontSize:11,fontWeight:700,opacity:.85 }}> · ~{Math.max(1,Math.round(dk*3))}  {tt("د بالسيارة")}</span></div>;
                  })()}
                  <DriverOfferBox lang={dl()} booking={r} uid={user.uid} data={data} C={C} mine={myOffers[r.id]} onSent={(id,exp)=>setMyOffers(p=>({...p,[id]:exp}))} />
                  <div style={{ display:"flex",gap:8 }}>
                    <button onClick={()=>rejectBooking(r.id)} style={{ flex:1,background:C.redLight,border:"none",borderRadius:14,padding:"14px",color:C.red,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14 }}>❌</button>
                    <button onClick={()=>acceptBooking(r)} style={{ flex:3,background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:14,padding:"14px",color:"#fff",fontFamily:"inherit",fontWeight:900,cursor:"pointer",fontSize:15,boxShadow:`0 8px 18px ${C.green}55` }}>{tt("✅ قبول")} {r.price}  {tt("دج")}</button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {online&&bookings.length===0&&!acceptedBooking&&(
            <div style={{ margin:"16px 20px",background:C.card,borderRadius:"6px 24px 24px 24px",padding:32,border:`1px solid ${C.border}`,textAlign:"center" }}>
              <div style={{ fontSize:48,marginBottom:12 }}>🕐</div>
              <div style={{ fontWeight:700,fontSize:16,color:C.text,marginBottom:8 }}>{tt("لا توجد طلبات حالياً")}</div>
              <div style={{ fontSize:13,color:C.textMuted }}>{tt("انتظر... ستصلك طلبات قريباً")}</div>
            </div>
          )}

          {!online&&(
            <div style={{ margin:"16px 20px",background:C.card,borderRadius:"6px 24px 24px 24px",padding:32,border:`1px solid ${C.border}`,textAlign:"center" }}>
              <div style={{ fontSize:56,marginBottom:16 }}>😴</div>
              <div style={{ fontWeight:700,fontSize:18,color:C.text,marginBottom:8 }}>{tt("أنت غير متصل")}</div>
              <div style={{ fontSize:12,color:C.textMuted,marginBottom:12,maxWidth:280,marginInline:"auto",lineHeight:1.6 }}>{tt("لا نتتبع موقعك وأنت غير متصل. يبدأ التتبع عند الضغط على «الاتصال» ويتوقف فور الخروج.")}</div>
              <button onClick={toggleOnline} style={{ background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:14,padding:"14px 40px",color:"#fff",fontFamily:"inherit",fontWeight:800,fontSize:15,cursor:"pointer" }}>{tt("🟢 تفعيل الاتصال")}</button>
            </div>
          )}
        </>)}

        {tab==="profile"&&(
          <div style={{ padding:"20px 20px 100px" }}>
            <div style={{ background:C.card,borderRadius:20,padding:28,border:`1px solid ${C.border}`,textAlign:"center",marginBottom:14 }}>
              <div style={{ width:80,height:80,borderRadius:"50%",background:`linear-gradient(135deg,${C.orange},${C.orangeDark})`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:36,margin:"0 auto 16px",border:`4px solid ${C.border}`,overflow:"hidden" }}>
                {data?.selfieUrl?<img src={data.selfieUrl} alt="av" style={{ width:"100%",height:"100%",objectFit:"cover" }} />:"👨‍✈️"}
              </div>
              <div style={{ fontWeight:900,fontSize:20,color:C.text,marginBottom:4 }}>{data?.name||tt("سائق")}</div>
              <div style={{ fontSize:13,color:C.textMuted,marginBottom:4 }}>{data?.email||user?.email}</div>
              <div style={{ fontSize:13,color:C.textMuted,marginBottom:4 }}>🚗 {data?.carBrand} {data?.carModel} {data?.carYear} · {data?.carColor}</div>
              <div style={{ fontSize:13,color:C.textMuted,marginBottom:4 }}>📍 {data?.wilaya}</div>
              {data?.plateNumber&&<div style={{ fontSize:13,color:C.textLight,direction:"ltr",marginBottom:8 }}>🔢 {data.plateNumber}</div>}
              <div style={{ display:"flex",gap:8,justifyContent:"center",flexWrap:"wrap" }}>
                <div style={{ background:C.greenLight,color:C.green,padding:"5px 14px",borderRadius:20,fontSize:12,fontWeight:700 }}>{tt("✅ معتمد")}</div>
                <div style={{ background:C.yellowLight,color:C.yellow,padding:"5px 14px",borderRadius:20,fontSize:12,fontWeight:700 }}>⭐ {data?.rating||tt("جديد")}</div>
                <div style={{ background:C.goldLight,color:C.gold,padding:"5px 14px",borderRadius:20,fontSize:12,fontWeight:700 }}>🏆 {data?.totalRides||0}  {tt("رحلة")}</div>
              </div>
            </div>

            <div style={{ display:"flex",flexDirection:"column",gap:10 }}>
              <Collapsible C={C} icon="💰" title={tt("المال والاشتراك")} defaultOpen>
              <button onClick={()=>setShowWallet(true)} style={{ background:`linear-gradient(135deg,${C.green},${C.greenDark})`,border:"none",borderRadius:16,padding:"16px 20px",color:"#fff",fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14,display:"flex",alignItems:"center",gap:12,textAlign:"start" }}>
                <span style={{ fontSize:22 }}>💰</span>
                <div style={{ flex:1 }}><div style={{ fontWeight:800 }}>{tt("المحفظة والإحالة")}</div><div style={{ fontSize:12,opacity:0.85,marginTop:2 }}>⭐ {data?.points||0}  {tt("نقطة · شارك كودك واكسب المزيد")}</div></div>
                <span>{arrow()}</span>
              </button>
              <button onClick={()=>setShowSubscription(true)} style={{ background:`linear-gradient(135deg,${C.goldLight},#fde8eb)`,border:`1px solid ${C.gold}44`,borderRadius:16,padding:"16px 20px",color:C.text,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14,display:"flex",alignItems:"center",gap:12,textAlign:"start" }}>
                <span style={{ fontSize:22 }}>💳</span>
                <div style={{ flex:1 }}><div style={{ fontWeight:700, color:C.gold }}>{tt("الاشتراكات والعروض")}</div><div style={{ fontSize:12,color:C.textMuted,marginTop:2 }}>{tt("🎁 مجاني حالياً خلال فترة الإطلاق")}</div></div>
                <span style={{ color:C.textMuted }}>{arrow()}</span>
              </button>
              <button onClick={()=>setShowEarnings(true)} style={{ background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"16px 20px",color:C.text,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14,display:"flex",alignItems:"center",gap:12,textAlign:"start" }}>
                <span style={{ fontSize:22 }}>📊</span>
                <div style={{ flex:1 }}><div style={{ fontWeight:700 }}>{tt("الإيرادات والرحلات")}</div><div style={{ fontSize:12,color:C.textMuted,marginTop:2 }}>{tt("إحصاءات مفصلة بالفترات")}</div></div>
                <span style={{ color:C.textMuted }}>{arrow()}</span>
              </button>
              </Collapsible>
              <Collapsible C={C} icon="⚙️" title={tt("حسابي")}>
              <button onClick={()=>setShowChangeVehicle(true)} style={{ background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"16px 20px",color:C.text,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14,display:"flex",alignItems:"center",gap:12,textAlign:"start" }}>
                <span style={{ fontSize:22 }}>🚗</span>
                <div style={{ flex:1 }}><div style={{ fontWeight:700 }}>{tt("تغيير السيارة")}</div><div style={{ fontSize:12,color:C.textMuted,marginTop:2 }}>{tt("تحديث بيانات سيارتك")}</div></div>
                <span style={{ color:C.textMuted }}>{arrow()}</span>
              </button>
              <button onClick={()=>setShowReset(true)} style={{ background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"16px 20px",color:C.text,fontFamily:"inherit",fontWeight:700,cursor:"pointer",fontSize:14,display:"flex",alignItems:"center",gap:12,textAlign:"start" }}>
                <span style={{ fontSize:22 }}>🔐</span>
                <div style={{ flex:1 }}><div style={{ fontWeight:700 }}>{tt("تغيير / استرجاع كلمة المرور")}</div><div style={{ fontSize:12,color:C.textMuted,marginTop:2 }}>{tt("إرسال رابط الاسترجاع لبريدك")}</div></div>
                <span style={{ color:C.textMuted }}>{arrow()}</span>
              </button>
              </Collapsible>
              <Collapsible C={C} icon="🛟" title={tt("المساعدة والدعم")}>
                <SupportItems C={C} lang={dl()} role="driver" uid={user?.uid} />
              </Collapsible>
              {onSwitchRole&&<button onClick={()=>onSwitchRole("passenger")} style={{ background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"16px 20px",color:C.text,fontFamily:"inherit",fontWeight:700,cursor:"pointer",textAlign:"start",display:"flex",alignItems:"center",gap:14 }}>
                <span style={{ fontSize:22 }}>🧍</span>
                <div style={{ flex:1 }}><div style={{ fontWeight:700 }}>{tt("التبديل إلى حساب الراكب")}</div><div style={{ fontSize:12,color:C.textMuted,marginTop:2 }}>{tt("نفس الحساب ونفس المحفظة")}</div></div>
                <span style={{ color:C.textMuted }}>{arrow()}</span>
              </button>}
              <button onClick={onLogout} style={{ background:C.redLight,border:`1px solid ${C.red}44`,borderRadius:16,padding:16,color:C.red,fontFamily:"inherit",fontWeight:800,fontSize:15,cursor:"pointer" }}>{tt("🚪 تسجيل الخروج")}</button>
              <div style={{ background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"12px 16px",display:"flex",alignItems:"center",gap:10 }}>
                <span style={{ fontSize:20 }}>🌐</span>
                <div style={{ flex:1,fontWeight:700,color:C.text,fontSize:14 }}>{tt("اللغة")}</div>
                {[["ar","العربية"],["fr","Français"],["en","English"]].map(([c,n])=><button key={c} onClick={()=>{ if(c===dl()) return; if(setLang) setLang(c); setTimeout(()=>window.location.reload(),150); }} style={{ background:dl()===c?C.green:C.bg,color:dl()===c?"#fff":C.text,border:`1px solid ${dl()===c?C.green:C.border}`,borderRadius:10,padding:"6px 10px",fontFamily:"inherit",fontWeight:700,fontSize:12,cursor:"pointer" }}>{n}</button>)}
              </div>
              <LegalLinks lang={dl()} dark={false} />
            </div>
          </div>
        )}
      </div>

      <BottomNav C={C} lang={dl()} labels={[tt("الرئيسية"),tt("الأرباح"),tt("المحفظة"),tt("حسابي")]} icons={[0,4,2,3]} active={tab==="profile"?3:0}
        onTab={i=>{ if(i===0) setTab("home"); else if(i===1) setShowEarnings(true); else if(i===2) setShowWallet(true); else setTab("profile"); }} />
      <style>{`@import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;500;600;700&display=swap'); @keyframes pulse{0%,100%{opacity:1}50%{opacity:0.4}} @keyframes spin{to{transform:rotate(360deg)}}`}</style>
    </div>
  );
}
