/**
 * AL-BURAQ - Firebase Cloud Functions
 * (1) الإشعارات التلقائية لكل أحداث التطبيق (FCM)
 * (2) نظام OTP عبر smssak
 *
 * تثبيت:
 * npm install -g firebase-tools
 * firebase login
 * firebase init functions (اختر JavaScript)
 * ضع هذا الملف في مجلد functions/
 * firebase functions:secrets:set SMSSAK_API_KEY
 * firebase functions:secrets:set SMSSAK_PROJECT_ID
 * firebase deploy --only functions
 */

const functions = require("firebase-functions");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { setGlobalOptions } = require("firebase-functions/v2");
// سقف أمان لعدد النسخ المتزامنة لكل دالة v2 (يمنع تضخّم الفاتورة عند هجوم/ذروة). يُرفع لدالة محددة عند الحاجة.
setGlobalOptions({ maxInstances: 50 });
const admin = require("firebase-admin");

admin.initializeApp();
const db = admin.firestore();
const messaging = admin.messaging();

// ============================================================
// ============  تطبيع رقم الهاتف — مصدر الحقيقة الوحيد  =========
// ============================================================
// كل نقطة دخول (checkPhoneRegistered / sendOtpTwilio / verifyOtpTwilio) تمر عبر
// هذه الدالة قبل أي بحث/إنشاء في Firebase Auth. الهدف: مهما كتب المستخدم رقمه
// (بمسافات، بصفر بادئ، بـ 213 أو +213 أو 00213 في البداية...) يجب أن ينتج
// دائمًا نفس النص +213XXXXXXXXX — وإلا فسيُنشئ Firebase Auth حسابًا جديدًا
// مختلفًا لكل صياغة مختلفة، وهذا بالضبط ما كان يسبب تعدد الحسابات لنفس الرقم.
function normalizePhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("00213")) digits = digits.slice(5);
  else if (digits.startsWith("213")) digits = digits.slice(3);
  else if (digits.startsWith("0")) digits = digits.slice(1);
  if (!/^\d{9}$/.test(digits)) return null; // رقم جزائري غير صحيح
  return `+213${digits}`;
}

// ============================================================
// ==================  1) نظام الإشعارات (FCM)  =================
// ============================================================

// لغة إشعارات المستخدم (محفوظة في ملفه من التطبيق): ar | fr | en
const lg = (d) => { const l = d && d.lang; return l === "fr" || l === "en" ? l : "ar"; };
const L3 = (l, ar, fr, en) => (l === "fr" ? fr : l === "en" ? en : ar);

async function sendNotification(token, title, body, data = {}) {
  if (!token) return null;
  try {
    const message = {
      token,
      notification: { title, body },
      data: Object.fromEntries(
        Object.entries({ ...data, click_action: "FLUTTER_NOTIFICATION_CLICK" })
          .map(([k, v]) => [k, String(v)])
      ),
      android: {
        priority: "high",
        notification: {
          sound: "default",
          channel_id: "alburaq_channel",
          click_action: "FLUTTER_NOTIFICATION_CLICK",
          icon: "ic_notification",
          color: "#00b37e",
        },
      },
      webpush: {
        notification: {
          icon: "/logo192.png",
          badge: "/logo192.png",
          requireInteraction: true,
          vibrate: [200, 100, 200, 100, 200],
          actions: [
            { action: "open", title: "📱 فتح التطبيق" },
            { action: "dismiss", title: "✕ إغلاق" },
          ],
        },
        fcmOptions: { link: "https://alburaq-dz.vercel.app" },
      },
      apns: {
        payload: {
          aps: {
            sound: "default",
            badge: 1,
            "content-available": 1,
          },
        },
      },
    };
    const response = await messaging.send(message);
    console.log(`✅ إشعار أُرسل: ${response}`);
    return response;
  } catch (e) {
    console.error(`❌ خطأ في الإشعار:`, e.message);
    return null;
  }
}

async function sendToMultiple(tokens, title, body, data = {}) {
  if (!tokens || tokens.length === 0) return;
  const promises = tokens.map(token => sendNotification(token, title, body, data));
  return Promise.allSettled(promises);
}

// ===== 1. إشعار السائق عند وجود طلب جديد =====
exports.onNewBooking = functions.runWith({ maxInstances: 100, memory: "512MB" }).firestore
  .document("bookings/{bookingId}")
  .onCreate(async (snap, context) => {
    const booking = snap.data();
    if (booking.status !== "pending") return null;

    const { bookingId } = context.params;
    const { originLat, originLng, price, distanceKm, passengers, luggageWeight } = booking;

    // قفل يمنع الإرسال المزدوج — onCreate قد يُستدعى أكثر من مرة لنفس الحدث
    // (موثّق رسميًا في Firebase)، وهذا كان يسبب وصول نفس الإشعار مرتين للسائق.
    const bookingRef = db.collection("bookings").doc(bookingId);
    try {
      const alreadyNotified = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(bookingRef);
        if (freshSnap.data()?.notifiedAt) return true; // أُرسل من قبل بالفعل
        tx.update(bookingRef, { notifiedAt: admin.firestore.FieldValue.serverTimestamp() });
        return false;
      });
      if (alreadyNotified) {
        console.log(`⏭️ تم تجاهل استدعاء مكرر لنفس الطلب ${bookingId}`);
        return null;
      }
    } catch (e) {
      console.error("خطأ في قفل منع التكرار:", e);
    }

    try {
      let radiusKm = 8;
      try { const ps = await db.collection("settings").doc("pricing").get(); const rv = Number(ps.data()?.dispatchRadiusKm); if (rv > 0) radiusKm = rv; } catch (e) {}
      // استعلام جغرافي (نطاق خط العرض) يقلل القراءات؛ يتطلب فهرساً مركباً، وإن لم يوجد يرجع للاستعلام الشامل
      const dLatDeg = radiusKm / 111;
      let driversSnap;
      try {
        driversSnap = await db.collection("drivers")
          .where("isOnline", "==", true)
          .where("verificationStatus", "==", "approved")
          .where("location.lat", ">=", originLat - dLatDeg)
          .where("location.lat", "<=", originLat + dLatDeg)
          .limit(400).get();
      } catch (e) {
        console.warn("geo query fallback (create index drivers: isOnline, verificationStatus, location.lat):", e.code || e.message);
        driversSnap = await db.collection("drivers")
          .where("isOnline", "==", true)
          .where("verificationStatus", "==", "approved")
          .limit(1500).get();
      }
      const nearbyTokens = [];
      driversSnap.forEach(doc => {
        const driver = doc.data();
        if (!driver.fcmToken || !driver.location) return;
        // سائق مشغول برحلة (آخر 3 ساعات) لا يُنبَّه بطلبات جديدة
        if (driver.busy && Date.now() - (Number(driver.busyAt) || 0) < 3 * 3600 * 1000) return;

        const R = 6371;
        const dLat = (driver.location.lat - originLat) * Math.PI / 180;
        const dLng = (driver.location.lng - originLng) * Math.PI / 180;
        const a = Math.sin(dLat/2)**2 + Math.cos(originLat*Math.PI/180) * Math.cos(driver.location.lat*Math.PI/180) * Math.sin(dLng/2)**2;
        const dist = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

        if (dist <= radiusKm) {
          nearbyTokens.push(driver.fcmToken);
        }
      });

      if (nearbyTokens.length === 0) {
        console.log("لا يوجد سائقون قريبون");
        return null;
      }

      const luggageLabel = luggageWeight === "less25" ? "أقل من 25كغ" :
                           luggageWeight === "25to40" ? "25-40كغ" : "أكثر من 40كغ";

      const title = "🚕 طلب جديد قريب منك!";
      const body = `💰 ${price} دج · 📏 ${distanceKm?.toFixed(1)} كم · 👥 ${passengers||1} راكب · 🧳 ${luggageLabel}`;

      await sendToMultiple(nearbyTokens, title, body, {
        type: "new_booking",
        bookingId,
        price: String(price),
        distanceKm: String(distanceKm),
        screen: "home",
      });

      console.log(`📬 إشعار أُرسل لـ ${nearbyTokens.length} سائق`);
    } catch (e) {
      console.error("خطأ في onNewBooking:", e);
    }
    return null;
  });

// ===== 2. إشعار الراكب عند قبول السائق =====
exports.onBookingAccepted = functions.firestore
  .document("bookings/{bookingId}")
  .onUpdate(async (change, context) => {
    const before = change.before.data();
    const after = change.after.data();
    const { bookingId } = context.params;

    // عروض السعر المضاد: تُحذف عند خروج الطلب من حالة الانتظار
    if (before.status === "pending" && after.status !== "pending") {
      try { await db.recursiveDelete(change.after.ref.collection("offers")); } catch (e) { console.error("offers cleanup", e.message); }
    }
    // الراكب قبل عرض سائق: نُبلغ السائق (الراكب هو من قبل فلا حاجة لإشعاره)
    if (before.status === "pending" && after.status === "accepted" && after.offerAccepted && after.driverId) {
      try {
        const dd = (await db.collection("drivers").doc(after.driverId).get()).data();
        if (dd?.fcmToken) await sendNotification(dd.fcmToken, L3(lg(dd), "🎉 قبل الراكب عرضك", "🎉 Le passager a accepté votre offre", "🎉 The rider accepted your offer"), L3(lg(dd), `السعر ${after.price} دج — توجّه إلى نقطة الانطلاق`, `Prix ${after.price} DA — rendez-vous au point de départ`, `Price ${after.price} DA — head to the pickup point`), { type: "offer_accepted", bookingId, screen: "app" });
      } catch (e) { console.error("offer accepted notify", e.message); }
    }

    if (before.status !== "accepted" && after.status === "accepted" && !after.offerAccepted) {
      try {
        const passengerSnap = await db.collection("passengers").doc(after.passengerId).get();
        const passenger = passengerSnap.data();
        if (!passenger?.fcmToken) return null;

        const driver = after.driverInfo;
        await sendNotification(
          passenger.fcmToken,
          L3(lg(passenger), "✅ تم قبول طلبك!", "✅ Votre demande est acceptée !", "✅ Your request was accepted!"),
          L3(lg(passenger), `🚕 ${driver?.name||"السائق"} في طريقه إليك · ${driver?.carBrand} ${driver?.carModel}`, `🚕 ${driver?.name||"Le chauffeur"} arrive · ${driver?.carBrand} ${driver?.carModel}`, `🚕 ${driver?.name||"Your driver"} is on the way · ${driver?.carBrand} ${driver?.carModel}`),
          { type: "booking_accepted", bookingId, screen: "app", driverName: driver?.name||"" }
        );
      } catch (e) { console.error("خطأ في onBookingAccepted:", e); }
    }

    if (before.status !== "arrived" && after.status === "arrived") {
      try {
        const passengerSnap = await db.collection("passengers").doc(after.passengerId).get();
        const passenger = passengerSnap.data();
        if (!passenger?.fcmToken) return null;

        await sendNotification(
          passenger.fcmToken,
          L3(lg(passenger), "🚕 السائق وصل!", "🚕 Votre chauffeur est arrivé !", "🚕 Your driver has arrived!"),
          L3(lg(passenger), "السائق بانتظارك عند نقطة الانطلاق", "Le chauffeur vous attend au point de départ", "Your driver is waiting at the pickup point"),
          { type: "driver_arrived", bookingId, screen: "app" }
        );
      } catch (e) { console.error("خطأ في onDriverArrived:", e); }
    }

    if (before.status === "accepted" && after.status === "cancelled") {
      try {
        const passengerSnap = await db.collection("passengers").doc(after.passengerId).get();
        const passenger = passengerSnap.data();
        if (!passenger?.fcmToken) return null;

        await sendNotification(
          passenger.fcmToken,
          L3(lg(passenger), "❌ تم إلغاء الرحلة", "❌ Course annulée", "❌ Trip cancelled"),
          L3(lg(passenger), "ألغى السائق رحلتك — ابحث عن سائق آخر", "Le chauffeur a annulé — cherchez un autre chauffeur", "The driver cancelled — look for another driver"),
          { type: "booking_cancelled", bookingId, screen: "app" }
        );
      } catch (e) { console.error("خطأ في onBookingCancelled:", e); }
    }

    if (before.status !== "completed" && after.status === "completed") {
      try {
        if (after.driverId) {
          const driverSnap = await db.collection("drivers").doc(after.driverId).get();
          const driver = driverSnap.data();
          if (driver?.fcmToken) {
            await sendNotification(
              driver.fcmToken,
              L3(lg(driver), "🏁 انتهت الرحلة!", "🏁 Course terminée !", "🏁 Trip finished!"),
              L3(lg(driver), `💰 ربحت ${after.price} دج · ⭐ لا تنسَ تقييم الراكب`, `💰 Vous avez gagné ${after.price} DA · ⭐ N'oubliez pas d'évaluer le passager`, `💰 You earned ${after.price} DA · ⭐ Don't forget to rate the rider`),
              { type: "trip_completed", bookingId, screen: "home" }
            );
          }
        }
      } catch (e) { console.error("خطأ في onTripCompleted:", e); }
    }

    return null;
  });

// ===== 3. إشعار الرسائل (Chat) =====
exports.onNewChatMessage = functions.firestore
  .document("chats/{bookingId}/messages/{messageId}")
  .onCreate(async (snap, context) => {
    const message = snap.data();
    const { bookingId } = context.params;

    try {
      const bookingSnap = await db.collection("bookings").doc(bookingId).get();
      if (!bookingSnap.exists) return null;
      const booking = bookingSnap.data();

      const senderId = message.senderId;
      let recipientToken = null;
      let recipientName = "";
      let recipientLang = "ar";

      if (senderId === booking.passengerId) {
        const driverSnap = await db.collection("drivers").doc(booking.driverId || booking.driverInfo?.uid || "_none_").get();
        recipientToken = driverSnap.data()?.fcmToken;
        recipientLang = lg(driverSnap.data());
        recipientName = booking.passengerName || L3(recipientLang, "الراكب", "Passager", "Rider");
      } else {
        const passengerSnap = await db.collection("passengers").doc(booking.passengerId).get();
        recipientToken = passengerSnap.data()?.fcmToken;
        recipientLang = lg(passengerSnap.data());
        recipientName = booking.driverInfo?.name || L3(recipientLang, "السائق", "Chauffeur", "Driver");
      }

      if (!recipientToken) return null;

      await sendNotification(
        recipientToken,
        L3(recipientLang, `💬 رسالة من ${message.senderName || recipientName}`, `💬 Message de ${message.senderName || recipientName}`, `💬 Message from ${message.senderName || recipientName}`),
        message.text?.substring(0, 100) || L3(recipientLang, "رسالة جديدة", "Nouveau message", "New message"),
        { type: "new_message", bookingId, screen: "chat" }
      );
    } catch (e) { console.error("خطأ في onNewChatMessage:", e); }

    return null;
  });

// ===== 4. إشعار التقييم =====
exports.onNewRating = functions.firestore
  .document("ratings/{ratingId}")
  .onCreate(async (snap, context) => {
    const rating = snap.data();
    const stars = Number(rating.rating);
    if (!(stars >= 1 && stars <= 5)) return null;
    const col = rating.type === "passenger_to_driver" ? "drivers" : rating.type === "driver_to_passenger" ? "passengers" : null;
    const target = rating.type === "passenger_to_driver" ? rating.driverId : rating.targetId;
    if (!col || !target) return null;

    // متوسط التقييم يُحسب هنا (الخادم) لا من التطبيق: لا يستطيع أحد تعديل تقييم غيره.
    try {
      await db.runTransaction(async (tx) => {
        const rs = await tx.get(snap.ref);
        if (!rs.exists || rs.data().applied) return;
        const ref = db.collection(col).doc(String(target));
        const u = await tx.get(ref);
        if (!u.exists) return;
        const d = u.data(), n = (d.totalRatings || 0) + 1;
        tx.update(ref, { rating: Math.round((((d.rating || 0) * (d.totalRatings || 0) + stars) / n) * 10) / 10, totalRatings: n });
        tx.update(snap.ref, { applied: true });
      });
    } catch (e) { console.error("onNewRating avg:", e.message); }

    if (rating.type !== "passenger_to_driver") return null;
    try {
      const driverSnap = await db.collection("drivers").doc(rating.driverId).get();
      const driver = driverSnap.data();
      if (!driver?.fcmToken) return null;
      const starsTxt = "⭐".repeat(stars);
      await sendNotification(
        driver.fcmToken,
        L3(lg(driver), `${starsTxt} تقييم جديد`, `${starsTxt} Nouvelle évaluation`, `${starsTxt} New rating`),
        rating.comment ? `"${rating.comment.substring(0, 80)}"` : L3(lg(driver), `حصلت على ${stars}/5 نجوم`, `Vous avez reçu ${stars}/5 étoiles`, `You got ${stars}/5 stars`),
        { type: "new_rating", screen: "profile" }
      );
    } catch (e) { console.error("خطأ في onNewRating:", e); }
    return null;
  });

// ===== 5. إشعار قبول الاشتراك =====
exports.onSubscriptionApproved = functions.firestore
  .document("drivers/{driverId}")
  .onUpdate(async (change, context) => {
    const before = change.before.data();
    const after = change.after.data();

    if (before.subscription?.status !== "active" && after.subscription?.status === "active") {
      try {
        if (!after.fcmToken) return null;
        await sendNotification(
          after.fcmToken,
          L3(lg(after), "✅ تم تفعيل اشتراكك!", "✅ Abonnement activé !", "✅ Subscription activated!"),
          L3(lg(after), `🎉 اشتراك ${after.subscription.planLabel} نشط الآن · ${after.subscription.duration} يوم`, `🎉 Abonnement ${after.subscription.planLabel} actif · ${after.subscription.duration} jour(s)`, `🎉 ${after.subscription.planLabel} plan is now active · ${after.subscription.duration} day(s)`),
          { type: "subscription_activated", screen: "profile" }
        );
      } catch (e) { console.error("خطأ في onSubscriptionApproved:", e); }
    }

    if (before.verificationStatus !== "rejected" && after.verificationStatus === "rejected") {
      try {
        if (!after.fcmToken) return null;
        await sendNotification(
          after.fcmToken,
          L3(lg(after), "❌ تم رفض طلب التوثيق", "❌ Vérification refusée", "❌ Verification rejected"),
          after.rejectionReason ? L3(lg(after), `السبب: ${after.rejectionReason}`, `Motif : ${after.rejectionReason}`, `Reason: ${after.rejectionReason}`) : L3(lg(after), "يرجى مراجعة بياناتك وإعادة التقديم", "Vérifiez vos données et soumettez à nouveau", "Please review your details and resubmit"),
          { type: "verification_rejected", screen: "profile" }
        );
      } catch (e) { console.error("خطأ في onVerificationRejected:", e); }
    }

    if (before.verificationStatus !== "approved" && after.verificationStatus === "approved") {
      try {
        if (!after.fcmToken) return null;
        await sendNotification(
          after.fcmToken,
          L3(lg(after), "✅ تم قبول توثيقك!", "✅ Vérification approuvée !", "✅ Verification approved!"),
          L3(lg(after), "🎉 مرحباً بك في AL-BURAQ — يمكنك الآن استقبال الطلبات", "🎉 Bienvenue sur AL-BURAQ — vous pouvez maintenant recevoir des courses", "🎉 Welcome to AL-BURAQ — you can now receive requests"),
          { type: "verification_approved", screen: "home" }
        );
      } catch (e) { console.error("خطأ في onVerificationApproved:", e); }
    }

    return null;
  });

// ===== 6. إشعار SOS للأدمن =====
exports.onSOSAlert = functions.firestore
  .document("sos_alerts/{alertId}")
  .onCreate(async (snap, context) => {
    const alert = snap.data();
    try {
      await notifyAdmins([], "🆘 طلب مساعدة طارئ!", `${alert.passengerName || "راكب"} يحتاج مساعدة فورية`, { type: "sos_alert", alertId: context.params.alertId });
      const adminSnap = await db.collection("admins").where("role", "==", "super").limit(1).get();
      if (adminSnap.empty) return null;

      const adminToken = adminSnap.docs[0].data()?.fcmToken;
      if (!adminToken) return null;

      await sendNotification(
        adminToken,
        "🆘 طلب مساعدة طارئ!",
        `${alert.passengerName || "راكب"} يحتاج مساعدة فورية`,
        { type: "sos_alert", screen: "admin", alertId: context.params.alertId }
      );
    } catch (e) { console.error("خطأ في onSOSAlert:", e); }
    return null;
  });

// ===== 7. إشعار تبليغ جديد للأدمن =====
exports.onNewReport = functions.firestore
  .document("reports/{reportId}")
  .onCreate(async (snap, context) => {
    const report = snap.data();
    try {
      const adminSnap = await db.collection("admins").where("role", "==", "super").limit(1).get();
      if (adminSnap.empty) return null;

      const adminToken = adminSnap.docs[0].data()?.fcmToken;
      if (!adminToken) return null;

      await sendNotification(
        adminToken,
        "🚨 تبليغ جديد",
        `بلاغ عن ${report.targetType === "driver" ? "سائق" : "راكب"}: ${report.targetName} — ${report.reason?.substring(0, 60)}`,
        { type: "new_report", screen: "admin" }
      );
    } catch (e) { console.error("خطأ في onNewReport:", e); }
    return null;
  });


// ============================================================
// ==================  3) نظام الإحالة بالنقاط  =================
// ============================================================
// كلما زاد عدد المدعوين زادت نقاط كل دعوة (يجب أن تطابق ReferralShare.jsx في الواجهة)
const REFERRAL_BONUSES = { 5: 50, 15: 150, 30: 400 };
const REFERRAL_WELCOME = 20;
function referralPerInvite(n) { return n >= 30 ? 60 : n >= 15 ? 50 : n >= 5 ? 40 : 30; }

async function processReferral(snap, collectionName) {
  const data = snap.data() || {};
  const code = String(data.referredBy || "").trim().toUpperCase();
  if (!code || data.referralRewarded) return null;

  // ابحث عن صاحب الكود في الركاب ثم السائقين
  let refDoc = null;
  for (const col of ["passengers", "drivers"]) {
    const q = await db.collection(col).where("referralCode", "==", code).limit(1).get();
    if (!q.empty) { refDoc = q.docs[0]; break; }
  }
  const invalid = !refDoc || refDoc.id === snap.id ||
    (refDoc.data().phone && data.phone && refDoc.data().phone === data.phone);
  if (invalid) {
    await snap.ref.set({ referralRewarded: true, referralInvalid: true }, { merge: true });
    return null;
  }

  let reward = null;
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(snap.ref);
    if (fresh.data()?.referralRewarded) return;             // منع التكرار
    const refSnap = await tx.get(refDoc.ref);
    const count = (refSnap.data().referralCount || 0) + 1;
    const per = referralPerInvite(count);
    const bonus = REFERRAL_BONUSES[count] || 0;
    reward = { count, per, bonus, total: per + bonus, token: refSnap.data().fcmToken || null, lang: lg(refSnap.data()) };
    const FV = admin.firestore.FieldValue;
    tx.update(refDoc.ref, { referralCount: count, points: FV.increment(per + bonus) });
    tx.update(snap.ref, { referralRewarded: true, points: FV.increment(REFERRAL_WELCOME) });
    const log = db.collection("point_transactions");
    tx.set(log.doc(), { uid: refDoc.id, type: "referral", points: per, from: snap.id, createdAt: FV.serverTimestamp() });
    if (bonus) tx.set(log.doc(), { uid: refDoc.id, type: "bonus", points: bonus, milestone: count, createdAt: FV.serverTimestamp() });
    tx.set(log.doc(), { uid: snap.id, type: "welcome", points: REFERRAL_WELCOME, createdAt: FV.serverTimestamp() });
  });

  if (reward?.token) {
    await sendNotification(
      reward.token,
      L3(reward.lang, "🎉 صديقك انضم بكودك!", "🎉 Votre ami a rejoint avec votre code !", "🎉 Your friend joined with your code!"),
      L3(reward.lang, `+${reward.total} نقطة${reward.bonus ? ` (منها مكافأة ${reward.bonus})` : ""} · عدد دعواتك: ${reward.count}`, `+${reward.total} points${reward.bonus ? ` (dont bonus ${reward.bonus})` : ""} · invitations : ${reward.count}`, `+${reward.total} points${reward.bonus ? ` (incl. ${reward.bonus} bonus)` : ""} · invites: ${reward.count}`),
      { type: "referral_reward", screen: "wallet" }
    );
  }
  return null;
}

exports.onPassengerReferral = functions.firestore
  .document("passengers/{id}")
  .onCreate((snap) => processReferral(snap, "passengers").catch((e) => { console.error("referral error:", e); return null; }));

exports.onDriverReferral = functions.firestore
  .document("drivers/{id}")
  .onCreate((snap) => processReferral(snap, "drivers").catch((e) => { console.error("referral error:", e); return null; }));

// ============================================================
// ==================  2) نظام OTP (smssak)  ====================
// ============================================================

const SMSSAK_KEY = defineSecret("SMSSAK_API_KEY");
const SMSSAK_PROJECT_ID = defineSecret("SMSSAK_PROJECT_ID");

// عناوين smssak (Cloud Run). الاسم الثاني احتياطي إن كان أحد الحرفين (l / 1) مقروءاً خطأً.
const SMSSAK_SEND_URLS = [
  "https://sendotp-47lvvvrp4a-uc.a.run.app",
  "https://sendotp-471vvvrp4a-uc.a.run.app",
];
const SMSSAK_VERIFY_URLS = [
  "https://verifyotp-47lvvvrp4a-uc.a.run.app",
  "https://verifyotp-471vvvrp4a-uc.a.run.app",
];
// واتساب (4 دج للرسالة مقابل 8 دج لـ SMS) — إرسال فقط، بلا نقطة تحقق: نولّد الرمز ونتحقق منه نحن
const SMSSAK_WA_URLS = [
  "https://sendwhatsappmessage-47lvvvrp4a-uc.a.run.app",
  "https://sendwhatsappmessage-471vvvrp4a-uc.a.run.app",
];
const WA_TEMPLATES = { ar: "smssak_otp_ar", fr: "smssak_otp_fr", en: "smssak_otp" }; // قوالب Authentication معتمدة
const WA_CODE_TTL_MS = 5 * 60 * 1000;
// صيغة الرقم المرسل إلى smssak: "local" = 0XXXXXXXXX ، "nozero" = XXXXXXXXX ، "intl" = +213XXXXXXXXX
const SMSSAK_PHONE_FORMAT = "local";
function toSmssakPhone(e164) {
  const nine = e164.replace("+213", "");
  if (SMSSAK_PHONE_FORMAT === "intl") return e164;
  if (SMSSAK_PHONE_FORMAT === "nozero") return nine;
  return "0" + nine;
}

// POST إلى smssak مع تجربة العنوان الاحتياطي عند فشل الاتصال (DNS/شبكة) فقط
async function smssakPost(urls, body) {
  let lastErr;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", key: SMSSAK_KEY.value() },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      return { ok: res.status === 200, status: res.status, text, json };
    } catch (e) {
      lastErr = e; // فشل اتصال → جرّب العنوان التالي
    }
  }
  throw lastErr;
}

const WARM = 0; // نسخ "دافئة" لدوال الدخول/التسجيل (تلغي التأخر عند أول طلب). ضع 0 لإلغاء الكلفة الشهرية الصغيرة.
const scryptAsync = (pw, salt, len) => new Promise((res, rej) => require("crypto").scrypt(pw, salt, len, (e, k) => (e ? rej(e) : res(k))));
// حدّ معدّل بسيط على Firestore (لكل مفتاح: عدد أقصى خلال نافذة). عند عطل البنية يفتح (لا يحجب المستخدمين).
async function rateLimit(key, max, windowMs, msg) {
  const id = require("crypto").createHash("sha256").update(String(key)).digest("hex").slice(0, 40);
  const ref = db.collection("rate_limits").doc(id);
  let blocked = false;
  try {
    blocked = await db.runTransaction(async (tx) => {
      const s = await tx.get(ref), d = s.exists ? s.data() : null, now = Date.now();
      if (!d || now - d.start > windowMs) { tx.set(ref, { start: now, count: 1 }); return false; }
      if (d.count >= max) return true;
      tx.update(ref, { count: d.count + 1 });
      return false;
    });
  } catch (e) { console.error("rateLimit infra error (fail-open):", e.message); return; }
  if (blocked) throw new HttpsError("resource-exhausted", msg || "محاولات كثيرة، حاول لاحقاً");
}
function clientIp(request) {
  const xf = request.rawRequest?.headers?.["x-forwarded-for"];
  return String((xf ? String(xf).split(",")[0] : request.rawRequest?.ip) || "unknown").trim();
}
const OTP_REGION = "europe-west1"; // يطابق المنطقة في App.jsx (cloudFunctions)

// ===== تسجيل الدخول بكود الحساب (بدون OTP) =====
// يُصلح خللاً جوهرياً: تسجيل الدخول القديم كان يستخدم Firebase Anonymous Auth،
// الذي يمنح كل جلسة معرّفاً (uid) عشوائياً مختلفاً عن معرّف الحساب الحقيقي المسجَّل
// وقت التسجيل (المرتبط برقم الهاتف عبر verifyOtpTwilio) — فيبدو الحساب "جديداً"
// في كل تسجيل دخول رغم وجوده فعلاً. هذه الدالة تُسجّل الدخول بنفس المعرّف الحقيقي دائماً.
// ---- أكواد الحساب (PIN): تُحفظ مشفّرة في user_secrets (للخادم فقط) ----
async function pinHashOf(pin) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { pinSalt: salt, pinHash: (await scryptAsync(String(pin), salt, 32)).toString("hex") };
}
async function pinHashMatches(sec, pin) {
  if (!sec || !sec.pinHash || !sec.pinSalt) return false;
  const H = Buffer.from(sec.pinHash, "hex"), G = await scryptAsync(String(pin || ""), sec.pinSalt, 32);
  return H.length === G.length && crypto.timingSafeEqual(H, G);
}
function plainEq(a, b) {
  const A = Buffer.from(String(a ?? "")), B = Buffer.from(String(b ?? ""));
  return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
}
// حد المحاولات: 5 أخطاء ← قفل 15 دقيقة (لكل حساب)
async function pinLockCheck(uid) {
  const s = await db.collection("pin_attempts").doc(uid).get();
  const until = s.exists ? (s.data().lockedUntil || 0) : 0;
  if (until > Date.now()) throw new HttpsError("resource-exhausted", "تم قفل الحساب مؤقتاً بسبب محاولات خاطئة، حاول بعد 15 دقيقة");
}
async function pinFail(uid) {
  const ref = db.collection("pin_attempts").doc(uid);
  const s = await ref.get();
  const fails = (s.exists ? (s.data().fails || 0) : 0) + 1;
  await ref.set(fails >= 5 ? { fails: 0, lockedUntil: Date.now() + 15 * 60000 } : { fails, lockedUntil: 0 }, { merge: true });
}
async function pinOkReset(uid) { await db.collection("pin_attempts").doc(uid).set({ fails: 0, lockedUntil: 0 }, { merge: true }); }
// يتحقق من PIN مقابل المشفّر، وإلا مقابل النص القديم (ثم يرحّله ويحذف النص)
async function verifyPinFor(uid, pin) {
  const secRef = db.collection("user_secrets").doc(uid);
  const [secSnap, dSnap, pSnap] = await Promise.all([secRef.get(), db.collection("drivers").doc(uid).get(), db.collection("passengers").doc(uid).get()]);
  if (secSnap.exists && secSnap.data().pinHash) return await pinHashMatches(secSnap.data(), pin);
  const legacy = [dSnap, pSnap].find((x) => x.exists && x.data().pinCode != null);
  if (legacy && plainEq(legacy.data().pinCode, pin)) { await storePin(uid, pin); return true; }
  return false;
}
async function storePin(uid, pin) {
  await db.collection("user_secrets").doc(uid).set({ ...(await pinHashOf(pin)), pinUpdatedAt: FV.serverTimestamp() }, { merge: true });
  for (const col of ["drivers", "passengers"]) {
    const r = db.collection(col).doc(uid);
    const s = await r.get();
    if (s.exists && s.data().pinCode !== undefined) await r.update({ pinCode: FV.delete() });
  }
}

exports.loginWithPin = onCall(
  { region: OTP_REGION, memory: "512MiB", maxInstances: 100, minInstances: WARM, cpu: 1, concurrency: 40 },
  async (request) => {
    const phone = normalizePhone(request.data?.phone);
    const pin = request.data?.pin;
    if (!phone || !pin) {
      throw new HttpsError("invalid-argument", "بيانات ناقصة");
    }
    let userRecord;
    try {
      userRecord = await admin.auth().getUserByPhoneNumber(phone);
    } catch (e) {
      throw new HttpsError("not-found", "الرقم غير مسجل");
    }
    const uid = userRecord.uid;
    await pinLockCheck(uid);
    const [driverSnap, passengerSnap] = await Promise.all([
      admin.firestore().collection("drivers").doc(uid).get(),
      admin.firestore().collection("passengers").doc(uid).get(),
    ]);
    const driverData = driverSnap.exists ? driverSnap.data() : null;
    const passengerData = passengerSnap.exists ? passengerSnap.data() : null;
    if (!(driverData || passengerData) || !(await verifyPinFor(uid, pin))) {
      await pinFail(uid);
      throw new HttpsError("invalid-argument", "كود الحساب غير صحيح");
    }
    await pinOkReset(uid);
    const customToken = await admin.auth().createCustomToken(uid);
    return {
      customToken, uid,
      hasDriver: !!driverData, hasPassenger: !!passengerData,
      driverName: driverData?.name || null, passengerName: passengerData?.name || null,
    };
  }
);

// تعيين/تغيير كود الحساب: إما بالكود القديم الصحيح، أو بعد اجتياز OTP قبل أقل من 15 دقيقة
exports.setPin = onCall({ region: OTP_REGION, memory: "512MiB", maxInstances: 60 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "سجّل الدخول أولاً");
  const pin = String(request.data?.pin || "");
  if (pin.length < 4 || pin.length > 64) throw new HttpsError("invalid-argument", "الكود قصير (4 أحرف على الأقل)");
  const oldPin = request.data?.oldPin;
  if (oldPin != null && oldPin !== "") {
    await pinLockCheck(uid);
    if (!(await verifyPinFor(uid, oldPin))) { await pinFail(uid); throw new HttpsError("permission-denied", "كلمة المرور الحالية غير صحيحة"); }
    await pinOkReset(uid);
  } else {
    const mRef = db.collection("pin_reset_ok").doc(uid);
    const m = await mRef.get();
    if (!m.exists || (Date.now() - (m.data().at || 0)) > 15 * 60000) throw new HttpsError("permission-denied", "أعد التحقق برمز SMS ثم حاول مجدداً");
    await mRef.delete().catch(() => {});
  }
  await storePin(uid, pin);
  return { ok: true };
});

// ترحيل مرة واحدة: يحوّل كل الأكواد النصية القديمة إلى مشفّرة (المدير الرئيسي فقط)
exports.migratePins = onCall({ region: OTP_REGION, timeoutSeconds: 540 }, async (req) => {
  const t = req.auth?.token || {};
  if (t.email !== "abdouhaffar@gmail.com" || t.firebase?.sign_in_provider !== "password") throw new HttpsError("permission-denied", "للمدير الرئيسي فقط");
  let migrated = 0;
  for (const col of ["drivers", "passengers"]) {
    for (let round = 0; round < 200; round++) {
      const snap = await db.collection(col).orderBy("pinCode").limit(200).get();
      if (snap.empty) break;
      for (const d of snap.docs) {
        const pin = d.data().pinCode;
        const secRef = db.collection("user_secrets").doc(d.id);
        const sec = await secRef.get();
        if (!(sec.exists && sec.data().pinHash) && pin != null && String(pin).length > 0) await secRef.set({ ...(await pinHashOf(pin)), pinUpdatedAt: FV.serverTimestamp() }, { merge: true });
        await d.ref.update({ pinCode: FV.delete() });
        migrated++;
      }
    }
  }
  return { migrated };
});

// ===== التحقق من وجود حساب مسبقاً بنفس الرقم (قبل إرسال أي SMS) =====
exports.checkPhoneRegistered = onCall(
  { region: OTP_REGION, maxInstances: 100, minInstances: WARM },
  async (request) => {
    const phone = normalizePhone(request.data?.phone);
    const { role } = request.data || {};
    if (!phone) {
      throw new HttpsError("invalid-argument", "رقم هاتف غير صحيح");
    }
    try {
      const userRecord = await admin.auth().getUserByPhoneNumber(phone);
      // نتحقق من الرقم في مجموعتي السائقين والركاب معًا، وليس فقط في الدور
      // الحالي — هذا هو الثغرة التي كانت تسمح بإنشاء أكثر من حساب لنفس الرقم
      const [driverSnap, passengerSnap] = await Promise.all([
        admin.firestore().collection("drivers").doc(userRecord.uid).get(),
        admin.firestore().collection("passengers").doc(userRecord.uid).get(),
      ]);
      const targetCol = role === "driver" ? "drivers" : "passengers";
      const existsInTarget = targetCol === "drivers" ? driverSnap.exists : passengerSnap.exists;
      const existsInOther = targetCol === "drivers" ? passengerSnap.exists : driverSnap.exists;
      return { exists: existsInTarget, existsAsOtherRole: existsInOther };
    } catch (e) {
      // ما كاينش حساب Firebase بهذا الرقم أصلاً → مؤكد جديد
      return { exists: false, existsAsOtherRole: false };
    }
  }
);

// ===== إرسال رمز التحقق (SMS عبر smssak؛ واتساب عند تفعيله) =====
exports.sendOtpTwilio = onCall(
  { region: OTP_REGION, secrets: [SMSSAK_KEY, SMSSAK_PROJECT_ID], maxInstances: 60, minInstances: WARM },
  async (request) => {
    const phone = normalizePhone(request.data?.phone);
    if (!phone) {
      throw new HttpsError("invalid-argument", "رقم هاتف غير صحيح");
    }

    // قناة الإرسال التي اختارها المستخدم: sms (افتراضي) أو whatsapp
    const channel = request.data?.channel === "whatsapp" ? "whatsapp" : "sms";
    const waLang = ["ar", "fr", "en"].includes(request.data?.lang) ? request.data.lang : "ar";

    // تحقق من القفل المؤقت (5 محاولات خاطئة → قفل 24 ساعة)
    const attemptsRef = admin.firestore().collection("otp_attempts").doc(phone);
    const attemptsSnap = await attemptsRef.get();
    if (attemptsSnap.exists) {
      const d = attemptsSnap.data();
      if (d.lockedUntil && d.lockedUntil.toDate() > new Date()) {
        throw new HttpsError("resource-exhausted", "تم قفل حسابك مؤقتاً بسبب محاولات خاطئة متكررة");
      }
    }
    // حدّ الإرسال: 3 رموز/ساعة لكل رقم (يحمي رصيد الرسائل) + سقف سخي لكل IP (شبكات الجوال تتشارك العنوان)
    await rateLimit("otp:" + phone, 3, 3600000, "تجاوزت عدد الرموز المسموح، حاول بعد ساعة");
    await rateLimit("otpip:" + clientIp(request), 300, 3600000, "طلبات كثيرة من هذا الاتصال، حاول لاحقاً");

    // SMS أغلى من واتساب (8 مقابل 4 دج): سقف أشدّ لطلبات SMS المباشرة
    if (channel === "sms") await rateLimit("otpsms:" + phone, 2, 3600000, "تجاوزت عدد رسائل SMS المسموحة، جرّب واتساب أو حاول بعد ساعة");
    const codeRef = admin.firestore().collection("otp_codes").doc(phone);
    // واتساب أولاً: نولّد رمزاً من 4 أرقام ونحفظ بصمته فقط. إن فشل الإرسال نكمل بـ SMS تلقائياً
    if (channel === "whatsapp") {
      try {
        const nodeCrypto = require("crypto");
        const code = String(nodeCrypto.randomInt(0, 10000)).padStart(4, "0");
        const salt = nodeCrypto.randomBytes(8).toString("hex");
        const hash = nodeCrypto.createHash("sha256").update(salt + ":" + phone + ":" + code).digest("hex");
        const r = await smssakPost(SMSSAK_WA_URLS, {
          country: "DZ",
          phone: toSmssakPhone(phone),
          projectId: SMSSAK_PROJECT_ID.value(),
          templateName: WA_TEMPLATES[waLang],
          parameters: [code],
        });
        if (!r.ok) throw new Error("wa " + r.status + " " + r.text);
        await codeRef.set({ salt, hash, expiresAt: Date.now() + WA_CODE_TTL_MS });
        return { success: true, channel: "whatsapp" };
      } catch (e) {
        console.error("whatsapp send failed, fallback to SMS:", e?.message || e);
      }
    }
    try {
      await codeRef.delete().catch(() => {}); // رمز واتساب قديم لا يجب أن يبقى صالحاً بعد إرسال SMS
      const r = await smssakPost(SMSSAK_SEND_URLS, {
        country: "dz",
        projectId: SMSSAK_PROJECT_ID.value(),
        phone: toSmssakPhone(phone),
      });
      if (!r.ok) {
        console.error("smssak send failed:", r.status, r.text);
        throw new Error("smssak " + r.status);
      }
      return { success: true, channel: "sms", fallback: channel === "whatsapp" };
    } catch (e) {
      console.error("smssak send error:", e);
      throw new HttpsError("internal", "فشل إرسال رمز التحقق");
    }
  }
);

// ===== التحقق من الرمز + إنشاء/تسجيل الدخول في Firebase =====
exports.verifyOtpTwilio = onCall(
  { region: OTP_REGION, secrets: [SMSSAK_KEY, SMSSAK_PROJECT_ID], maxInstances: 100, minInstances: WARM },
  async (request) => {
    const phone = normalizePhone(request.data?.phone);
    const code = request.data?.code;
    if (!phone || !code) {
      throw new HttpsError("invalid-argument", "بيانات ناقصة");
    }

    const attemptsRef = admin.firestore().collection("otp_attempts").doc(phone);
    const attemptsSnap = await attemptsRef.get();
    const attemptsData = attemptsSnap.exists ? attemptsSnap.data() : { failCount: 0, lockedUntil: null };

    if (attemptsData.lockedUntil && attemptsData.lockedUntil.toDate() > new Date()) {
      throw new HttpsError("resource-exhausted", "تم قفل حسابك مؤقتاً بسبب محاولات خاطئة متكررة");
    }

    let approved = false;
    // رمز واتساب محفوظ عندنا (بصمة فقط)؟ نتحقق منه محلياً، وإلا نسأل smssak
    const codeRef = admin.firestore().collection("otp_codes").doc(phone);
    const codeSnap = await codeRef.get();
    let waDoc = codeSnap.exists ? codeSnap.data() : null;
    if (waDoc && Number(waDoc.expiresAt || 0) < Date.now()) { await codeRef.delete().catch(() => {}); waDoc = null; }
    if (waDoc) {
      const nodeCrypto = require("crypto");
      const h = nodeCrypto.createHash("sha256").update(waDoc.salt + ":" + phone + ":" + String(code)).digest("hex");
      const A = Buffer.from(h), B = Buffer.from(String(waDoc.hash));
      approved = A.length === B.length && nodeCrypto.timingSafeEqual(A, B);
      if (approved) await codeRef.delete().catch(() => {}); // يُستعمل مرة واحدة
    } else try {
      const r = await smssakPost(SMSSAK_VERIFY_URLS, {
        country: "dz",
        phone: toSmssakPhone(phone),
        projectId: SMSSAK_PROJECT_ID.value(),
        otp: String(code),
      });
      console.log("smssak verify:", r.status, r.text);
      if (r.status >= 500) throw new Error("smssak " + r.status);
      const j = r.json || {};
      approved = r.ok && j.success !== false && j.verified !== false &&
                 j.valid !== false && !j.error;
    } catch (e) {
      console.error("smssak verify error:", e);
      throw new HttpsError("internal", "فشل التحقق من الرمز");
    }
    const check = { status: approved ? "approved" : "denied" };

    if (check.status !== "approved") {
      const newFailCount = (attemptsData.failCount || 0) + 1;
      const update = { failCount: newFailCount };
      if (newFailCount >= 5) {
        update.failCount = 0;
        update.lockedUntil = admin.firestore.Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000);
        await attemptsRef.set(update, { merge: true });
        throw new HttpsError("resource-exhausted", "تم قفل حسابك مؤقتاً 24 ساعة بسبب محاولات خاطئة متكررة");
      }
      await attemptsRef.set(update, { merge: true });
      throw new HttpsError("invalid-argument", "رمز التحقق خاطئ أو منتهي الصلاحية");
    }

    // نجاح التحقق → تصفير عداد المحاولات
    await attemptsRef.set({ failCount: 0, lockedUntil: null }, { merge: true });

    let userRecord;
    try {
      userRecord = await admin.auth().getUserByPhoneNumber(phone);
    } catch (e) {
      userRecord = await admin.auth().createUser({ phoneNumber: phone });
    }

    // علامة قصيرة العمر تثبت أن هذا الحساب اجتاز OTP للتو (تُستعمل لتعيين كود الحساب)
    await db.collection("pin_reset_ok").doc(userRecord.uid).set({ at: Date.now() });
    const customToken = await admin.auth().createCustomToken(userRecord.uid);
    return { customToken, uid: userRecord.uid };
  }
);

// ============ دخول الأدمن الثانوي (آمن، من جهة الخادم) ============
// يستبدل مقارنة الرمز داخل المتصفح. الرمز لا يغادر الخادم، وبعد النجاح يُصدر توكن مخصص يحمل admin:true
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const MAIL_USER = defineSecret("MAIL_USER");
const MAIL_PASS = defineSecret("MAIL_PASS");
exports.adminSignIn = onCall({ region: "europe-west1", secrets: [MAIL_USER, MAIL_PASS] }, async (req) => {
  const email = String(req.data?.email || "").trim().toLowerCase();
  const code = String(req.data?.code || "");
  if (!email || !code) throw new HttpsError("invalid-argument", "أدخل البريد والرمز");
  const snap = await db.collection("admins").where("email", "==", email).limit(1).get();
  const generic = new HttpsError("permission-denied", "البريد أو الرمز غير صحيح، أو لم يتم قبولك بعد");
  if (snap.empty) throw generic;
  const ref = snap.docs[0].ref, a = snap.docs[0].data();
  const lockedUntil = a.lockedUntil?.toMillis?.() || 0;
  if (lockedUntil > Date.now()) throw new HttpsError("resource-exhausted", "الحساب مقفل مؤقتاً بعد محاولات خاطئة، حاول لاحقاً");
  let match = false;
  if (a.codeHash && a.codeSalt) {
    const H = Buffer.from(a.codeHash, "hex"), G = crypto.scryptSync(code, a.codeSalt, 32);
    match = H.length === G.length && crypto.timingSafeEqual(H, G);
  } else if (a.code) { // قديم: لم يُشفَّر بعد
    const A = Buffer.from(String(a.code)), B = Buffer.from(code);
    match = A.length === B.length && crypto.timingSafeEqual(A, B);
  }
  const ok = a.approved === true && match;
  if (!ok) {
    const fails = (a.failedAttempts || 0) + 1;
    await ref.update({ failedAttempts: fails, ...(fails >= 5 ? { failedAttempts: 0, lockedUntil: admin.firestore.Timestamp.fromMillis(Date.now() + 15 * 60000) } : {}) });
    throw generic;
  }
  await ref.update({ failedAttempts: 0 });
  // تحقق ثنائي بالبريد (اختياري: يفعّله المدير الرئيسي من الإعدادات ← الأمان)
  const sec = (await db.collection("settings").doc("security").get()).data() || {};
  if (sec.admin2fa === true) {
    const cid = crypto.randomBytes(12).toString("hex");
    const otp = await issueOtp(db.collection("admin_challenges").doc(cid), { adminId: snap.docs[0].id });
    try { await sendMail(email, "رمز الدخول إلى لوحة AL-BURAQ", otpMail(otp, "رمز تأكيد الدخول")); }
    catch (e) { console.error("2FA mail failed", e?.message); throw new HttpsError("unavailable", "تعذّر إرسال رمز التحقق إلى البريد، حاول لاحقاً"); }
    return { needOtp: true, challenge: cid, hint: email.replace(/^(.).*(@.*)$/, "$1***$2") };
  }
  await ref.update({ lastLoginAt: admin.firestore.FieldValue.serverTimestamp() });
  const token = await admin.auth().createCustomToken("admin_" + snap.docs[0].id, { admin: true, subAdmin: true });
  return { token, name: a.name || email, id: snap.docs[0].id };
});

// ============================================================
// ====== أمان الأدمن: نسيان الرمز + تغييره + تحقق ثنائي ======
// ============================================================
function newCodeError(c) {
  c = String(c || "");
  if (c.length < 8) return "الرمز الجديد يجب ألا يقل عن 8 أحرف";
  if (!/[A-Za-z]/.test(c) || !/[0-9]/.test(c)) return "استعمل حروفاً وأرقاماً معاً";
  return null;
}
function hashCode(code) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { codeSalt: salt, codeHash: crypto.scryptSync(String(code), salt, 32).toString("hex") };
}
function checkCode(a, code) {
  code = String(code || "");
  if (a.codeHash && a.codeSalt) {
    const H = Buffer.from(a.codeHash, "hex"), G = crypto.scryptSync(code, a.codeSalt, 32);
    return H.length === G.length && crypto.timingSafeEqual(H, G);
  }
  if (a.code) { const A = Buffer.from(String(a.code)), B = Buffer.from(code); return A.length === B.length && crypto.timingSafeEqual(A, B); }
  return false;
}
async function sendMail(to, subject, html) {
  const t = nodemailer.createTransport({ service: "gmail", auth: { user: MAIL_USER.value(), pass: MAIL_PASS.value() } });
  await t.sendMail({ from: `AL-BURAQ <${MAIL_USER.value()}>`, to, subject, html });
}
function otpMail(otp, title) {
  return `<div dir="rtl" style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px;border:1px solid #e7e4fa;border-radius:16px"><h2 style="margin:0 0 8px;color:#1e1b4b">AL-BURAQ</h2><p style="color:#555">${title}</p><div style="font-size:34px;font-weight:800;letter-spacing:8px;text-align:center;background:#f1eefc;color:#5b3fe6;border-radius:12px;padding:14px;margin:16px 0">${otp}</div><p style="color:#888;font-size:12px">صالح لمدة 10 دقائق. إذا لم تطلبه فتجاهل الرسالة وغيّر رمزك.</p></div>`;
}
// يُنشئ رمزاً من 6 أرقام ويحفظ مشفّره في الوثيقة (لا يُحفظ نصاً)
async function issueOtp(ref, extra = {}) {
  const otp = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const salt = crypto.randomBytes(16).toString("hex");
  await ref.set({ ...extra, salt, hash: crypto.scryptSync(otp, salt, 32).toString("hex"), expiresAt: Date.now() + 10 * 60000, attempts: 0 }, { merge: true });
  return otp;
}
// يتحقق من الرمز (5 محاولات كحد أقصى) ويُرجع بيانات الوثيقة، أو يرمي خطأً
async function consumeOtp(ref, otp) {
  const bad = new HttpsError("permission-denied", "الرمز غير صحيح أو منتهي الصلاحية");
  const snap = await ref.get();
  if (!snap.exists) throw bad;
  const d = snap.data();
  if (!d.hash || d.expiresAt < Date.now() || (d.attempts || 0) >= 5) { await ref.delete().catch(() => {}); throw bad; }
  const H = Buffer.from(d.hash, "hex"), G = crypto.scryptSync(String(otp || ""), d.salt, 32);
  if (!(H.length === G.length && crypto.timingSafeEqual(H, G))) { await ref.update({ attempts: (d.attempts || 0) + 1 }); throw bad; }
  await ref.delete();
  return d;
}

// 1) طلب رمز استرجاع على البريد (يردّ دائماً بنجاح حتى لا يُكشف وجود الحساب)
exports.adminForgot = onCall({ region: "europe-west1", secrets: [MAIL_USER, MAIL_PASS] }, async (req) => {
  const email = String(req.data?.email || "").trim().toLowerCase();
  const ok = { ok: true };
  if (!email) throw new HttpsError("invalid-argument", "أدخل البريد");
  const snap = await db.collection("admins").where("email", "==", email).limit(1).get();
  if (snap.empty || snap.docs[0].data().approved !== true) return ok;
  const id = snap.docs[0].id, ref = db.collection("admin_resets").doc(id);
  const cur = (await ref.get()).data() || {};
  const now = Date.now();
  if (cur.sentAt && now - cur.sentAt < 60000) return ok;                       // مرة كل دقيقة
  const inHour = cur.hourStart && now - cur.hourStart < 3600000;
  if (inHour && (cur.hourCount || 0) >= 5) return ok;                            // 5 في الساعة
  const otp = await issueOtp(ref, { sentAt: now, hourStart: inHour ? cur.hourStart : now, hourCount: inHour ? (cur.hourCount || 0) + 1 : 1 });
  try { await sendMail(email, "استرجاع رمز الدخول — AL-BURAQ", otpMail(otp, "رمز استرجاع الدخول")); }
  catch (e) { console.error("reset mail failed", e?.message); }
  return ok;
});

// 2) تعيين رمز جديد بعد إدخال رمز البريد
exports.adminReset = onCall({ region: "europe-west1" }, async (req) => {
  const email = String(req.data?.email || "").trim().toLowerCase();
  const err = newCodeError(req.data?.newCode);
  if (err) throw new HttpsError("invalid-argument", err);
  const snap = await db.collection("admins").where("email", "==", email).limit(1).get();
  if (snap.empty || snap.docs[0].data().approved !== true) throw new HttpsError("permission-denied", "الرمز غير صحيح أو منتهي الصلاحية");
  await consumeOtp(db.collection("admin_resets").doc(snap.docs[0].id), req.data?.otp);
  await snap.docs[0].ref.update({ ...hashCode(req.data.newCode), code: FV.delete(), failedAttempts: 0, lockedUntil: FV.delete(), codeChangedAt: FV.serverTimestamp() });
  await db.collection("admin_actions").add({ action: "admin_code_reset", target: email, at: FV.serverTimestamp() }).catch(() => {});
  return { ok: true };
});

// 3) تغيير الرمز من داخل اللوحة (المدير الفرعي المسجَّل)
exports.adminChangeCode = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth?.token?.subAdmin) throw new HttpsError("permission-denied", "غير مصرّح");
  const err = newCodeError(req.data?.newCode);
  if (err) throw new HttpsError("invalid-argument", err);
  const ref = db.collection("admins").doc(String(req.auth.uid).replace(/^admin_/, ""));
  const snap = await ref.get();
  if (!snap.exists || !checkCode(snap.data(), req.data?.oldCode)) throw new HttpsError("permission-denied", "الرمز الحالي غير صحيح");
  await ref.update({ ...hashCode(req.data.newCode), code: FV.delete(), codeChangedAt: FV.serverTimestamp() });
  return { ok: true };
});

// 4) إتمام الدخول بعد رمز التحقق الثنائي
exports.adminVerify2fa = onCall({ region: "europe-west1" }, async (req) => {
  const cid = String(req.data?.challenge || "");
  if (!/^[a-f0-9]{24}$/.test(cid)) throw new HttpsError("invalid-argument", "طلب غير صالح");
  const d = await consumeOtp(db.collection("admin_challenges").doc(cid), req.data?.otp);
  const ref = db.collection("admins").doc(d.adminId), snap = await ref.get();
  if (!snap.exists || snap.data().approved !== true) throw new HttpsError("permission-denied", "غير مصرّح");
  await ref.update({ lastLoginAt: FV.serverTimestamp() });
  const token = await admin.auth().createCustomToken("admin_" + d.adminId, { admin: true, subAdmin: true });
  return { token, name: snap.data().name || snap.data().email, id: d.adminId };
});

// ---- تحقق ثنائي بالبريد للمدير الرئيسي (Firebase email/password) ----
// يُمنح بعد النجاح claim اسمه mfaUntil (12 ساعة) تشترطه قواعد Firestore عند تفعيل superMfa
const SUPER_EMAIL = "abdouhaffar@gmail.com";
function isSuperReq(req) {
  const t = req.auth?.token || {};
  return t.email === SUPER_EMAIL && t.firebase?.sign_in_provider === "password";
}
exports.adminSuperChallenge = onCall({ region: "europe-west1", secrets: [MAIL_USER, MAIL_PASS] }, async (req) => {
  if (!isSuperReq(req)) throw new HttpsError("permission-denied", "غير مصرّح");
  const force = req.data?.force === true; // اختبار البريد قبل التفعيل
  const sec = (await db.collection("settings").doc("security").get()).data() || {};
  if (!force && sec.superMfa !== true) return { needOtp: false };
  const ref = db.collection("admin_challenges").doc("super_" + req.auth.uid);
  const cur = (await ref.get()).data() || {};
  const now = Date.now();
  if (cur.sentAt && now - cur.sentAt < 45000) throw new HttpsError("resource-exhausted", "انتظر قليلاً قبل طلب رمز جديد");
  const otp = await issueOtp(ref, { sentAt: now });
  try { await sendMail(SUPER_EMAIL, "رمز دخول المدير الرئيسي - AL-BURAQ", otpMail(otp, "رمز تأكيد دخول المدير الرئيسي")); }
  catch (e) { console.error("super 2FA mail failed", e?.message); throw new HttpsError("unavailable", "تعذّر إرسال الرمز إلى البريد (تحقق من MAIL_USER / MAIL_PASS)"); }
  return { needOtp: true, hint: SUPER_EMAIL.replace(/^(.).*(@.*)$/, "$1***$2") };
});
exports.adminSuperVerify = onCall({ region: "europe-west1" }, async (req) => {
  if (!isSuperReq(req)) throw new HttpsError("permission-denied", "غير مصرّح");
  await consumeOtp(db.collection("admin_challenges").doc("super_" + req.auth.uid), req.data?.otp);
  const u = await admin.auth().getUser(req.auth.uid);
  const until = Math.floor(Date.now() / 1000) + 12 * 3600;
  await admin.auth().setCustomUserClaims(req.auth.uid, { ...(u.customClaims || {}), mfaUntil: until });
  return { ok: true, until };
});

// ============================================================
// ====== أكواد الخصم والعروض + الرحلات المجدولة (دفعة 2) ======
// ============================================================
const { onSchedule } = require("firebase-functions/v2/scheduler");
const FV = admin.firestore.FieldValue;

function promoDiscount(p, price) {
  let d = p.type === "percent" ? Math.round((price * Number(p.value || 0)) / 100) : Number(p.value || 0);
  if (p.type === "percent" && Number(p.maxDiscount) > 0) d = Math.min(d, Number(p.maxDiscount));
  return Math.max(0, Math.min(d, price - 50)); // لا ينزل السعر عن 50 دج
}
// يتحقق من صلاحية الكود. يرمي HttpsError بسبب مفهوم للمستخدم
async function checkPromo(code, uid, price, rideType) {
  code = String(code || "").trim().toUpperCase();
  if (!code) throw new HttpsError("invalid-argument", "أدخل الكود");
  const snap = await db.collection("promos").doc(code).get();
  if (!snap.exists) throw new HttpsError("not-found", "كود غير صالح");
  const p = snap.data();
  const now = Date.now();
  if (p.active === false) throw new HttpsError("failed-precondition", "هذا الكود متوقف");
  if (p.startsAt?.toMillis && p.startsAt.toMillis() > now) throw new HttpsError("failed-precondition", "هذا الكود لم يبدأ بعد");
  if (p.expiresAt?.toMillis && p.expiresAt.toMillis() < now) throw new HttpsError("failed-precondition", "انتهت صلاحية الكود");
  if (Number(p.maxUses) > 0 && (p.usedCount || 0) >= Number(p.maxUses)) throw new HttpsError("failed-precondition", "استُنفدت استعمالات هذا الكود");
  if (Number(p.minPrice) > 0 && price < Number(p.minPrice)) throw new HttpsError("failed-precondition", `الحد الأدنى للسعر ${p.minPrice} دج`);
  if (Array.isArray(p.rideTypes) && p.rideTypes.length && !p.rideTypes.includes(rideType)) throw new HttpsError("failed-precondition", "الكود لا يشمل هذه الفئة");
  const perUser = Number(p.perUser) > 0 ? Number(p.perUser) : 1;
  const used = await db.collection("promo_usage").doc(`${code}_${uid}`).get();
  if (used.exists && (used.data().count || 0) >= perUser) throw new HttpsError("failed-precondition", "استعملت هذا الكود من قبل");
  return { code, promo: p, discount: promoDiscount(p, price) };
}

exports.validatePromo = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول أولاً");
  const price = Number(req.data?.price) || 0;
  if (price <= 0) throw new HttpsError("invalid-argument", "سعر غير صالح");
  const r = await checkPromo(req.data?.code, req.auth.uid, price, req.data?.rideType);
  if (r.discount <= 0) throw new HttpsError("failed-precondition", "لا خصم على هذا السعر");
  return { code: r.code, discount: r.discount, title: r.promo.title || "" };
});

exports.listOffers = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) return { offers: [] };
  const snap = await db.collection("promos").where("public", "==", true).get();
  const now = Date.now();
  const offers = snap.docs.map((d) => ({ code: d.id, ...d.data() }))
    .filter((p) => p.active !== false && !(p.expiresAt?.toMillis && p.expiresAt.toMillis() < now) && !(p.startsAt?.toMillis && p.startsAt.toMillis() > now) && !(Number(p.maxUses) > 0 && (p.usedCount || 0) >= Number(p.maxUses)))
    .slice(0, 5).map((p) => ({ code: p.code, title: p.title || "", type: p.type, value: p.value }));
  return { offers };
});

// عند إنشاء طلب بكود خصم: نعيد التحقق من الخادم ونسجّل الاستعمال، ونعلّم أي تلاعب
exports.onBookingPromoUsed = functions.firestore.document("bookings/{id}").onCreate(async (snap, ctx) => {
  const b = snap.data();
  if (!b.promoCode) return null;
  const ref = snap.ref;
  try {
    const r = await checkPromo(b.promoCode, b.passengerId, Number(b.originalPrice) || 0, b.rideType);
    if (Number(b.discount) > r.discount + 1) {
      await ref.update({ promoFlag: "mismatch", promoExpected: r.discount });
      await db.collection("reports").add({ targetId: b.passengerId, targetName: b.passengerName || "راكب", targetType: "passenger", reporterId: "system", reporterName: "النظام (تلقائي)", reason: `خصم غير مطابق: ${b.discount} بدل ${r.discount} (كود ${b.promoCode})`, status: "pending", createdAt: FV.serverTimestamp() });
      return null;
    }
    await db.runTransaction(async (tx) => {
      const pr = db.collection("promos").doc(r.code), ur = db.collection("promo_usage").doc(`${r.code}_${b.passengerId}`);
      tx.update(pr, { usedCount: FV.increment(1), totalDiscount: FV.increment(Number(b.discount) || 0) });
      tx.set(ur, { code: r.code, uid: b.passengerId, count: FV.increment(1), lastBookingId: ctx.params.id, lastAt: FV.serverTimestamp() }, { merge: true });
    });
    await ref.update({ promoVerified: true });
  } catch (e) {
    await ref.update({ promoFlag: "invalid", promoError: String(e.message || e).slice(0, 120) }).catch(() => {});
    await db.collection("reports").add({ targetId: b.passengerId, targetName: b.passengerName || "راكب", targetType: "passenger", reporterId: "system", reporterName: "النظام (تلقائي)", reason: `كود خصم غير صالح استُعمل: ${b.promoCode} — ${e.message}`, status: "pending", createdAt: FV.serverTimestamp() }).catch(() => {});
  }
  return null;
});

// الرحلات المجدولة: كل 5 دقائق نُفعّل ما يقترب موعده (خلال 20 دقيقة) ونُخطر السائقين القريبين
exports.releaseScheduledRides = onSchedule({ schedule: "every 5 minutes", region: "europe-west1", timeZone: "Africa/Algiers" }, async () => {
  const horizon = Date.now() + 20 * 60000;
  // فقط المستحق منها (نطاق على scheduledAt)؛ إن لم يوجد الفهرس المركّب نرجع لقراءة محدودة
  let snap;
  try {
    snap = await db.collection("bookings").where("status", "==", "scheduled").where("scheduledAt", "<=", admin.firestore.Timestamp.fromMillis(horizon)).limit(300).get();
  } catch (e) {
    console.warn("scheduled index fallback:", e?.message);
    snap = await db.collection("bookings").where("status", "==", "scheduled").limit(1000).get();
  }
  const due = snap.docs.filter((d) => (d.data().scheduledAt?.toMillis?.() || Infinity) <= horizon);
  if (!due.length) return;
  for (const d of due) {
    const b = d.data();
    // سائقون قريبون فقط (صندوق جغرافي على خط العرض) بدل قراءة كل المتصلين
    let drSnap;
    try {
      drSnap = await db.collection("drivers").where("isOnline", "==", true).where("verificationStatus", "==", "approved")
        .where("location.lat", ">=", b.originLat - 0.06).where("location.lat", "<=", b.originLat + 0.06).limit(300).get();
    } catch (e) {
      console.warn("drivers geo fallback:", e?.message);
      drSnap = await db.collection("drivers").where("isOnline", "==", true).where("verificationStatus", "==", "approved").limit(500).get();
    }
    const drivers = drSnap.docs.map((x) => x.data()).filter((x) => x.fcmToken && x.location && !(x.busy && Date.now() - (Number(x.busyAt) || 0) < 3 * 3600 * 1000));
    await d.ref.update({ status: "pending", releasedAt: FV.serverTimestamp(), notifiedAt: FV.serverTimestamp() });
    const toRad = Math.PI / 180;
    const tokens = drivers.filter((dr) => {
      const dLat = (dr.location.lat - b.originLat) * toRad, dLng = (dr.location.lng - b.originLng) * toRad;
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(b.originLat * toRad) * Math.cos(dr.location.lat * toRad) * Math.sin(dLng / 2) ** 2;
      return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) <= 5;
    }).map((dr) => dr.fcmToken);
    await sendToMultiple(tokens, "🗓️ طلب مجدول قريب الموعد", `💰 ${b.price} دج · 📏 ${b.distanceKm?.toFixed?.(1)} كم`, { type: "new_booking", bookingId: d.id, price: String(b.price), screen: "home" });
  }
});

// ============================================================
// ====== المهام والحوافز + تعويض الخصومات للسائق (دفعة 3) ======
// ============================================================
const DONE_ST = ["completed", "rated"];
const DZ_OFFSET = 3600000; // الجزائر UTC+1 بدون توقيت صيفي
function periodStartDZ(period) {
  const local = new Date(Date.now() + DZ_OFFSET);
  let y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate();
  if (period === "weekly") { const back = (local.getUTCDay() + 1) % 7; const t = new Date(Date.UTC(y, m, d - back)); y = t.getUTCFullYear(); m = t.getUTCMonth(); d = t.getUTCDate(); }
  if (period === "monthly") d = 1;
  return { start: new Date(Date.UTC(y, m, d) - DZ_OFFSET), key: `${period[0]}${y}${String(m + 1).padStart(2, "0")}${String(d).padStart(2, "0")}` };
}

exports.claimMission = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const uid = req.auth.uid, missionId = String(req.data?.missionId || "");
  const mSnap = await db.collection("missions").doc(missionId).get();
  if (!mSnap.exists) throw new HttpsError("not-found", "المهمة غير موجودة");
  const m = mSnap.data();
  if (m.active === false || (m.expiresAt?.toMillis && m.expiresAt.toMillis() < Date.now())) throw new HttpsError("failed-precondition", "المهمة منتهية");
  const { start, key } = periodStartDZ(m.period || "daily");
  const rs = await db.collection("bookings").where("driverId", "==", uid).where("status", "in", DONE_ST).orderBy("createdAt", "desc").limit(500).get();
  const rides = rs.docs.map((d) => d.data()).filter((b) => ((b.completedAt || b.createdAt)?.toMillis?.() || 0) >= start.getTime());
  const progress = m.metric === "earnings" ? rides.reduce((s, b) => s + (b.price || 0), 0) : rides.length;
  if (progress < Number(m.target)) throw new HttpsError("failed-precondition", "لم تكتمل المهمة بعد");
  const claimRef = db.collection("mission_claims").doc(`${uid}_${missionId}_${key}`);
  const amount = Number(m.reward?.amount) || 0;
  await db.runTransaction(async (tx) => {
    if ((await tx.get(claimRef)).exists) throw new HttpsError("already-exists", "استلمت هذه المكافأة من قبل");
    tx.set(claimRef, { driverId: uid, missionId, periodKey: key, reward: m.reward || null, createdAt: FV.serverTimestamp() });
    const dRef = db.collection("drivers").doc(uid);
    if (m.reward?.type === "credit") {
      tx.update(dRef, { compensationCredit: FV.increment(amount) });
      tx.set(db.collection("driver_credits").doc(), { driverId: uid, amount, reason: "mission", missionId, title: m.title || "", createdAt: FV.serverTimestamp() });
    } else {
      tx.update(dRef, { points: FV.increment(amount) });
      tx.set(db.collection("point_transactions").doc(), { uid, type: "mission", points: amount, missionId, createdAt: FV.serverTimestamp() });
    }
  });
  return { label: m.reward?.type === "credit" ? `${amount} دج خصم من الاشتراك` : `${amount} نقطة` };
});

// تعويض السائق عن خصم الراكب: عند اكتمال رحلة بخصم موثَّق من الخادم
exports.onBookingCompensate = functions.firestore.document("bookings/{id}").onUpdate(async (change, ctx) => {
  const a = change.after.data(), b = change.before.data();
  if (!DONE_ST.includes(a.status) || DONE_ST.includes(b.status)) return null;
  if (!(a.discount > 0) || a.promoVerified !== true || a.compensated || !a.driverId) return null;
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(change.after.ref);
    if (fresh.data().compensated) return;
    tx.update(change.after.ref, { compensated: true });
    tx.update(db.collection("drivers").doc(a.driverId), { compensationCredit: FV.increment(a.discount) });
    tx.set(db.collection("driver_credits").doc(), { driverId: a.driverId, amount: a.discount, reason: "promo", promoCode: a.promoCode || "", bookingId: ctx.params.id, createdAt: FV.serverTimestamp() });
  });
  return null;
});

// ============================================================
// ====== الأمان من جهة الخادم (دفعة الحماية) ======
// ============================================================

// ---- 1) التحقق من رمز الركوب على الخادم: السائق لا يرى الرمز أبداً ----
exports.verifyRideCode = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول أولاً");
  const bookingId = String(req.data?.bookingId || "");
  const code = String(req.data?.code || "").replace(/\D/g, "");
  if (!bookingId || code.length !== 4) throw new HttpsError("invalid-argument", "أدخل الرمز المكوّن من 4 أرقام");
  const bRef = db.collection("bookings").doc(bookingId);
  const cRef = db.collection("ride_codes").doc(bookingId);
  const [bSnap, cSnap] = await Promise.all([bRef.get(), cRef.get()]);
  if (!bSnap.exists) throw new HttpsError("not-found", "الرحلة غير موجودة");
  const b = bSnap.data();
  if (b.driverId !== req.auth.uid) throw new HttpsError("permission-denied", "هذه الرحلة ليست لك");
  if (["completed", "cancelled", "done"].includes(b.status)) throw new HttpsError("failed-precondition", "الرحلة منتهية");
  if (!cSnap.exists) { // رحلة قديمة بلا رمز مخزَّن: نسمح بالمتابعة
    await bRef.update({ status: "arrived", arrivedAt: FV.serverTimestamp(), codeVerified: true });
    return { ok: true };
  }
  const c = cSnap.data();
  const lockedUntil = c.lockedUntil?.toMillis?.() || 0;
  if (lockedUntil > Date.now()) throw new HttpsError("resource-exhausted", "محاولات كثيرة، انتظر بضع دقائق أو اطلب الرمز من الراكب");
  const A = Buffer.from(String(c.code || "")), B = Buffer.from(code);
  const ok = A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
  if (!ok) {
    const fails = (c.fails || 0) + 1;
    await cRef.update(fails >= 5 ? { fails: 0, lockedUntil: admin.firestore.Timestamp.fromMillis(Date.now() + 5 * 60000) } : { fails });
    throw new HttpsError("permission-denied", "الرمز غير صحيح");
  }
  await cRef.update({ fails: 0 });
  await bRef.update({ status: "arrived", arrivedAt: FV.serverTimestamp(), codeVerified: true });
  return { ok: true };
});

// ---- 2) تشفير رموز المديرين الفرعيين: يحوّل code النصي إلى hash ويحذفه ----
exports.onAdminCodeHash = functions.firestore.document("admins/{id}").onWrite(async (change) => {
  if (!change.after.exists) return null;
  const a = change.after.data();
  if (!a.code) return null;
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(a.code), salt, 32).toString("hex");
  await change.after.ref.update({ codeSalt: salt, codeHash: hash, code: FV.delete() });
  return null;
});

// ---- 3) إيقاف الحسابات: يُفرض على مستوى الخادم عبر claim في الرمز المميز ----
async function setBlockedClaim(uid, blocked) {
  try {
    const u = await admin.auth().getUser(uid);
    const claims = { ...(u.customClaims || {}) };
    if (!!claims.blocked === blocked) return;
    if (blocked) claims.blocked = true; else delete claims.blocked;
    await admin.auth().setCustomUserClaims(uid, claims);
    if (blocked) await admin.auth().revokeRefreshTokens(uid);
  } catch (e) { console.error("setBlockedClaim", uid, e.message); }
}
function isBlockedDoc(d) {
  const until = d.suspendedUntil?.toMillis?.() || 0;
  return d.accountStatus === "banned" || (d.accountStatus === "suspended" && (!until || until > Date.now()));
}
const onStatus = (col) => functions.firestore.document(`${col}/{uid}`).onWrite(async (change, ctx) => {
  if (!change.after.exists) return null;
  const a = change.after.data(), b = change.before.exists ? change.before.data() : {};
  if (a.accountStatus === b.accountStatus && String(a.suspendedUntil?.toMillis?.()) === String(b.suspendedUntil?.toMillis?.())) return null;
  await setBlockedClaim(ctx.params.uid, isBlockedDoc(a));
  return null;
});
exports.onDriverStatus = onStatus("drivers");
exports.onPassengerStatus = onStatus("passengers");

// ينهي الإيقاف المؤقت المنتهي تلقائياً
exports.releaseExpiredSuspensions = onSchedule({ schedule: "every 15 minutes", region: "europe-west1" }, async () => {
  const now = admin.firestore.Timestamp.now();
  for (const col of ["drivers", "passengers"]) {
    const q = await db.collection(col).where("accountStatus", "==", "suspended").where("suspendedUntil", "<=", now).limit(200).get();
    for (const d of q.docs) await d.ref.update({ accountStatus: "active", suspendedUntil: FV.delete(), suspendReason: FV.delete() });
  }
});

// ============================================================
// ====== الرحلات التشاركية بين المدن + تحكم الأدمن بالولايات ======
// ============================================================
const WILAYAS = require("./wilayas.json");
const wByCode = (c) => WILAYAS.find((w) => w.c === String(c).padStart(2, "0"));
const hav = (a, b, c, d) => {
  const r = (x) => (x * Math.PI) / 180, R = 6371;
  const x = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
const wOf = (lat, lng) => {
  if (lat == null || lng == null) return null;
  let best = null, bd = 1e9;
  for (const w of WILAYAS) { const d = hav(lat, lng, w.lat, w.lng); if (d < bd) { bd = d; best = w; } }
  return best;
};
const sPrice = (total, n, uplift) => (n <= 1 ? Math.round(total) : Math.round((total / n) * (1 + uplift / 100) / 10) * 10);
async function getRegions() {
  const s = await db.collection("settings").doc("regions").get();
  return { restrict: false, enabled: [], intercityKm: 40, uplift: 20, maxSeatsLimit: 6, ...(s.exists ? s.data() : {}) };
}
const okRegion = (R, code) => !R.restrict || (R.enabled || []).includes(String(code));
async function mustBeDriver(uid) {
  const d = await db.collection("drivers").doc(uid).get();
  if (!d.exists) throw new HttpsError("permission-denied", "حساب السائق غير موجود");
  const x = d.data();
  if (x.accountStatus === "banned" || (x.accountStatus === "suspended")) throw new HttpsError("permission-denied", "حسابك موقوف");
  return x;
}
const driverCard = (x, uid) => ({ uid, name: x.name || "السائق", phone: x.phone || "", carBrand: x.carBrand || "", carModel: x.carModel || "", carColor: x.carColor || "", plateNumber: x.plateNumber || "", photo: x.selfieUrl || x.photoURL || null });
const need = (c, m) => { if (!c) throw new HttpsError("invalid-argument", m); };

// السائق ينشر رحلة بين مدينتين
exports.publishSharedTrip = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const uid = req.auth.uid, dr = await mustBeDriver(uid), R = await getRegions();
  const fromCode = String(req.data?.fromCode || (dr.wilaya || "").match(/\d+/)?.[0] || "").padStart(2, "0");
  const toCode = String(req.data?.toCode || "").padStart(2, "0");
  const seats = Math.floor(Number(req.data?.seats));
  const dep = Number(req.data?.departureAtMs);
  need(wByCode(fromCode) && wByCode(toCode) && fromCode !== toCode, "اختر ولايتين مختلفتين");
  if (!okRegion(R, fromCode) || !okRegion(R, toCode)) throw new HttpsError("failed-precondition", "إحدى الولايتين غير مفعّلة بعد");
  if (!(seats >= 2 && seats <= R.maxSeatsLimit)) throw new HttpsError("invalid-argument", `عدد المقاعد من 2 إلى ${R.maxSeatsLimit}`);
  if (!(dep > Date.now() - 5 * 60000 && dep < Date.now() + 30 * 86400000)) throw new HttpsError("invalid-argument", "موعد الانطلاق غير صالح");
  const open = await db.collection("shared_trips").where("driverId", "==", uid).where("status", "in", ["open", "started"]).get();
  if (open.size >= 3) throw new HttpsError("resource-exhausted", "لديك رحلات تشاركية كثيرة مفتوحة");
  const ps = (await db.collection("settings").doc("pricing").get()).data() || {};
  const p = { perKm: 30, base: 40, min: 100, ...ps };
  const a = wByCode(fromCode), b = wByCode(toCode);
  const km = Math.round(hav(a.lat, a.lng, b.lat, b.lng) * 1.25);
  const baseTotal = Math.max(p.min, Math.round(((p.base + km * p.perKm + Math.round(km / 70 * 60) * (p.perMin || 0)) * ((p.mult || {}).economy || 1) * (p.surge || 1)) / 10) * 10);
  const ref = await db.collection("shared_trips").add({
    driverId: uid, driverInfo: driverCard(dr, uid), fromCode, toCode, fromName: a.n, toName: b.n,
    originLat: a.lat, originLng: a.lng, destLat: b.lat, destLng: b.lng, km, baseTotal, uplift: R.uplift,
    departureAt: admin.firestore.Timestamp.fromMillis(dep), maxSeats: seats, seatsTaken: 0, bookingIds: [],
    status: "open", source: "published", createdAt: FV.serverTimestamp(),
  });
  return { id: ref.id, baseTotal, km };
});

// ينضم الحجز إلى رحلة داخل معاملة (يمنع تجاوز المقاعد)
async function joinTx(tx, tripRef, bRef, driverInfo, driverUid) {
  const [t, b] = await Promise.all([tx.get(tripRef), tx.get(bRef)]);
  if (!t.exists || !b.exists) throw new HttpsError("not-found", "غير موجود");
  const T = t.data(), B = b.data();
  if (T.status !== "open") throw new HttpsError("failed-precondition", "الرحلة لم تعد متاحة");
  if (T.seatsTaken >= T.maxSeats) throw new HttpsError("failed-precondition", "اكتملت المقاعد");
  if (B.status !== "shared_pending" || B.tripId) throw new HttpsError("failed-precondition", "الطلب لم يعد متاحاً");
  tx.update(tripRef, { seatsTaken: T.seatsTaken + 1, bookingIds: FV.arrayUnion(bRef.id) });
  tx.update(bRef, { status: "shared_booked", tripId: tripRef.id, driverId: T.driverId, driverInfo: T.driverInfo, soloPrice: B.soloPrice || B.price || 0, sharedJoinedAt: FV.serverTimestamp() });
}

// الراكب ينضم إلى رحلة منشورة
exports.joinSharedTrip = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const bookingId = String(req.data?.bookingId || ""), tripId = String(req.data?.tripId || "");
  need(bookingId && tripId, "بيانات ناقصة");
  const bRef = db.collection("bookings").doc(bookingId), tRef = db.collection("shared_trips").doc(tripId);
  await db.runTransaction(async (tx) => {
    const [b, t] = await Promise.all([tx.get(bRef), tx.get(tRef)]);
    if (!b.exists || b.data().passengerId !== req.auth.uid) throw new HttpsError("permission-denied", "ليس طلبك");
    if (!t.exists) throw new HttpsError("not-found", "الرحلة غير موجودة");
    const B = b.data(), T = t.data();
    const o = wOf(B.originLat, B.originLng), d = wOf(B.destLat, B.destLng);
    if (!o || !d || o.c !== T.fromCode || d.c !== T.toCode) throw new HttpsError("failed-precondition", "مسارك لا يطابق هذه الرحلة");
    await joinTx(tx, tRef, bRef, T.driverInfo, T.driverId);
  });
  return { ok: true };
});

// السائق يقبل طلباً تشاركياً: ينضم لرحلته المفتوحة المطابقة أو يُنشئ رحلة جديدة بعدد مقاعد يحدده
exports.acceptSharedRequest = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const uid = req.auth.uid, dr = await mustBeDriver(uid), R = await getRegions();
  const bookingId = String(req.data?.bookingId || "");
  const bRef = db.collection("bookings").doc(bookingId);
  const bs = await bRef.get();
  if (!bs.exists) throw new HttpsError("not-found", "الطلب غير موجود");
  const B = bs.data();
  if (B.status !== "shared_pending" || B.tripId) throw new HttpsError("failed-precondition", "الطلب لم يعد متاحاً");
  const o = wOf(B.originLat, B.originLng), d = wOf(B.destLat, B.destLng);
  need(o && d, "إحداثيات الطلب ناقصة");
  if (!okRegion(R, o.c) || !okRegion(R, d.c)) throw new HttpsError("failed-precondition", "ولاية الطلب غير مفعّلة");
  const mine = await db.collection("shared_trips").where("driverId", "==", uid).where("status", "==", "open").get();
  const match = mine.docs.find((x) => x.data().fromCode === o.c && x.data().toCode === d.c && x.data().seatsTaken < x.data().maxSeats);
  if (match) {
    await db.runTransaction((tx) => joinTx(tx, match.ref, bRef, match.data().driverInfo, uid));
    return { tripId: match.id, joined: true };
  }
  const seats = Math.floor(Number(req.data?.seats));
  if (!(seats >= 2 && seats <= R.maxSeatsLimit)) throw new HttpsError("invalid-argument", `حدّد عدد المقاعد من 2 إلى ${R.maxSeatsLimit}`);
  if (mine.size + (await db.collection("shared_trips").where("driverId", "==", uid).where("status", "==", "started").get()).size >= 3) throw new HttpsError("resource-exhausted", "لديك رحلات مفتوحة كثيرة");
  const dep = B.scheduledAt?.toMillis?.() || Date.now();
  const tRef = db.collection("shared_trips").doc();
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(bRef);
    if (fresh.data().status !== "shared_pending" || fresh.data().tripId) throw new HttpsError("failed-precondition", "الطلب لم يعد متاحاً");
    tx.set(tRef, {
      driverId: uid, driverInfo: driverCard(dr, uid), fromCode: o.c, toCode: d.c, fromName: o.n, toName: d.n,
      originLat: B.originLat, originLng: B.originLng, destLat: B.destLat, destLng: B.destLng, km: Math.round(B.distanceKm || 0),
      baseTotal: Math.round(B.soloPrice || B.price || 0), uplift: R.uplift,
      departureAt: admin.firestore.Timestamp.fromMillis(dep), maxSeats: seats, seatsTaken: 1, bookingIds: [bookingId],
      status: "open", source: "request", createdAt: FV.serverTimestamp(),
    });
    tx.update(bRef, { status: "shared_booked", tripId: tRef.id, driverId: uid, driverInfo: driverCard(dr, uid), soloPrice: B.soloPrice || B.price || 0, sharedJoinedAt: FV.serverTimestamp() });
  });
  return { tripId: tRef.id, joined: false };
});

// انطلاق الرحلة: يُثبَّت عدد الركاب وسعر كل فرد
exports.startSharedTrip = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const tRef = db.collection("shared_trips").doc(String(req.data?.tripId || ""));
  return db.runTransaction(async (tx) => {
    const t = await tx.get(tRef);
    if (!t.exists || t.data().driverId !== req.auth.uid) throw new HttpsError("permission-denied", "ليست رحلتك");
    const T = t.data();
    if (T.status !== "open") throw new HttpsError("failed-precondition", "الرحلة ليست مفتوحة");
    const snaps = await Promise.all((T.bookingIds || []).map((id) => tx.get(db.collection("bookings").doc(id))));
    const live = snaps.filter((s) => s.exists && s.data().status === "shared_booked");
    if (!live.length) throw new HttpsError("failed-precondition", "لا يوجد ركاب بعد");
    const n = live.length, price = sPrice(T.baseTotal, n, T.uplift ?? 20);
    live.forEach((s) => tx.update(s.ref, { status: "shared_started", price, sharedPrice: price, finalPassengers: n, startedAt: FV.serverTimestamp() }));
    tx.update(tRef, { status: "started", finalPassengers: n, finalPrice: price, bookingIds: live.map((s) => s.id), startedAt: FV.serverTimestamp() });
    return { n, price, total: price * n };
  });
});

// إنهاء الرحلة: كل الحجوزات تصبح مكتملة (الدفع نقداً من كل راكب)
exports.completeSharedTrip = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const tRef = db.collection("shared_trips").doc(String(req.data?.tripId || ""));
  return db.runTransaction(async (tx) => {
    const t = await tx.get(tRef);
    if (!t.exists || t.data().driverId !== req.auth.uid) throw new HttpsError("permission-denied", "ليست رحلتك");
    const T = t.data();
    if (T.status !== "started") throw new HttpsError("failed-precondition", "الرحلة لم تنطلق");
    const snaps = await Promise.all((T.bookingIds || []).map((id) => tx.get(db.collection("bookings").doc(id))));
    snaps.filter((s) => s.exists && s.data().status === "shared_started").forEach((s) => tx.update(s.ref, { status: "completed", completedAt: FV.serverTimestamp() }));
    tx.update(tRef, { status: "completed", completedAt: FV.serverTimestamp() });
    return { ok: true };
  });
});

// الراكب يلغي مقعده (قبل الانطلاق)
exports.cancelSharedSeat = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const bRef = db.collection("bookings").doc(String(req.data?.bookingId || ""));
  await db.runTransaction(async (tx) => {
    const b = await tx.get(bRef);
    if (!b.exists || b.data().passengerId !== req.auth.uid) throw new HttpsError("permission-denied", "ليس طلبك");
    const B = b.data();
    if (!["shared_pending", "shared_booked"].includes(B.status)) throw new HttpsError("failed-precondition", "لا يمكن الإلغاء الآن");
    if (B.status === "shared_booked" && B.tripId) {
      const tRef = db.collection("shared_trips").doc(B.tripId), t = await tx.get(tRef);
      if (t.exists && t.data().status === "open") tx.update(tRef, { seatsTaken: Math.max(0, t.data().seatsTaken - 1), bookingIds: FV.arrayRemove(bRef.id) });
    }
    tx.update(bRef, { status: "cancelled", cancelledAt: FV.serverTimestamp(), cancelledBy: "passenger" });
  });
  return { ok: true };
});

// السائق يلغي رحلته: الركاب يعودون لقائمة الطلبات ليجدوا سائقاً آخر
exports.cancelSharedTrip = onCall({ region: "europe-west1" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const tRef = db.collection("shared_trips").doc(String(req.data?.tripId || ""));
  await db.runTransaction(async (tx) => {
    const t = await tx.get(tRef);
    if (!t.exists || t.data().driverId !== req.auth.uid) throw new HttpsError("permission-denied", "ليست رحلتك");
    if (t.data().status !== "open") throw new HttpsError("failed-precondition", "لا يمكن الإلغاء بعد الانطلاق");
    const snaps = await Promise.all((t.data().bookingIds || []).map((id) => tx.get(db.collection("bookings").doc(id))));
    snaps.filter((s) => s.exists && s.data().status === "shared_booked").forEach((s) => tx.update(s.ref, { status: "shared_pending", tripId: FV.delete(), driverId: FV.delete(), driverInfo: FV.delete() }));
    tx.update(tRef, { status: "cancelled", cancelledAt: FV.serverTimestamp() });
  });
  return { ok: true };
});

// تنظيف يومي لعدادات حدّ المعدّل القديمة (يبقي المجموعة صغيرة)
exports.cleanupRateLimits = onSchedule({ schedule: "every 24 hours", region: "europe-west1" }, async () => {
  const cutoff = Date.now() - 2 * 86400000;
  for (let i = 0; i < 10; i++) {
    const snap = await db.collection("rate_limits").where("start", "<", cutoff).limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
});

// ============================================================
// ====  إشعارات الأدمن على الهاتف + مراقبة الأعطال + نظافة  ====
// ============================================================
// admin_tokens/{adminUid}: {token, super, updatedAt} — يسجّله الأدمن من لوحته (بعد إذنه)
exports.adminRegisterToken = onCall({ region: "europe-west1", maxInstances: 5 }, async (req) => {
  if (!isAdminReq(req)) throw new HttpsError("permission-denied", "غير مصرّح");
  const token = String(req.data?.token || "");
  if (token.length < 20 || token.length > 4096) throw new HttpsError("invalid-argument", "رمز غير صالح");
  await db.collection("admin_tokens").doc(req.auth.uid).set({ token, super: isSuperReq(req), updatedAt: FV.serverTimestamp() }, { merge: true });
  return { ok: true };
});
// يرسل للأدمنات المحددين (uids) + المدير الرئيسي دائماً
async function notifyAdmins(uids, title, body, data = {}) {
  try {
    const tokens = new Set();
    const snaps = await Promise.all([...new Set(uids || [])].slice(0, 40).map((u) => db.collection("admin_tokens").doc(u).get()));
    snaps.forEach((s) => { if (s.exists && s.data().token) tokens.add(s.data().token); });
    const sup = await db.collection("admin_tokens").where("super", "==", true).limit(5).get();
    sup.docs.forEach((d) => { if (d.data().token) tokens.add(d.data().token); });
    if (tokens.size) await sendToMultiple([...tokens], title, body, { type: "admin", screen: "admin", ...data });
  } catch (e) { console.error("notifyAdmins:", e.message); }
}
// سائق قدّم وثائقه → أدمنات ولايته + الرئيسي (فحص دوري كل 10 دقائق بدل trigger على كل تحديث موقع)
exports.notifyPendingDrivers = onSchedule({ schedule: "every 10 minutes", region: "europe-west1" }, async () => {
  const snap = await db.collection("drivers").where("verificationStatus", "==", "pending").limit(100).get();
  for (const d of snap.docs) {
    const a = d.data(), key = String(a.submittedAt?.toMillis?.() || 1);
    if (a.notifiedKey === key) continue;
    await d.ref.update({ notifiedKey: key });
    await notifyAdmins(await adminsForWilaya(normWil(a.wilaya)), "🪪 طلب توثيق سائق", `${a.name || "سائق"} — ${a.wilaya || ""}`);
  }
});
// تنبيه ارتفاع الأعطال: إن تجاوز عدد أخطاء التطبيق الحدّ خلال 10 دقائق يصل تنبيه للمدير الرئيسي (مرة كل ساعة كحدّ أقصى)
exports.monitorFailures = onSchedule({ schedule: "every 10 minutes", region: "europe-west1" }, async () => {
  const since = admin.firestore.Timestamp.fromMillis(Date.now() - 10 * 60000);
  const cfg = (await db.collection("settings").doc("alerts").get()).data() || {};
  const limitN = Math.max(5, Number(cfg.errors10m) || 20);
  const cnt = (await db.collection("client_errors").where("at", ">", since).count().get()).data().count;
  if (cnt < limitN) return;
  const ref = db.collection("system_alerts").doc("monitor");
  const last = (await ref.get()).data()?.lastAt || 0;
  if (Date.now() - last < 3600000) return;
  const sample = await db.collection("client_errors").where("at", ">", since).limit(3).get();
  const msgs = sample.docs.map((d) => String(d.data().message || "").slice(0, 80));
  await ref.set({ lastAt: Date.now(), count: cnt, sample: msgs, at: FV.serverTimestamp() });
  await db.collection("system_alerts").add({ kind: "errors_spike", count: cnt, sample: msgs, at: FV.serverTimestamp() });
  await notifyAdmins([], "⚠️ ارتفاع في أعطال التطبيق", `${cnt} خطأ خلال 10 دقائق${msgs[0] ? ` — ${msgs[0]}` : ""}`, { type: "alert" });
});
// تنظيف مواقع السائقين القديمة (النسخة العامة المصغّرة للخريطة)
exports.cleanupDriverLocs = onSchedule({ schedule: "every 60 minutes", region: "europe-west1" }, async () => {
  const cutoff = Date.now() - 30 * 60000;
  for (let i = 0; i < 10; i++) {
    const snap = await db.collection("driver_locs").where("at", "<", cutoff).limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
});

// ============================================================
// ===============  المحفظة المالية + التحويلات  ===============
// ============================================================
// رصيد داخلي (دج صحيحة). كل حركة تمر من هنا فقط (العميل لا يكتب في المحافظ). كل تحويل: كود الحساب + معاملة ذرّية.
// wallets/{uid}            : { no, balance, dayKey, daySent }
// wallets/{uid}/tx/{id}    : سجل الحركات
// wallet_index/{no}        : { uid }  (خادم فقط) — للبحث برقم المحفظة
// wallet_idem/{key}        : منع تكرار نفس العملية عند ضغطتين/إعادة اتصال
const WALLET_ALPHA = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // بلا 0/O/1/I لتفادي الالتباس
const WALLET_MIN = 50, WALLET_MAX = 50000, WALLET_DAY_MAX = 100000;
const WALLET_ADMIN_MAX = 500000, WALLET_SUBADMIN_MAX = 50000;
const isAdminReq = (req) => isSuperReq(req) || req.auth?.token?.admin === true;

function walletCheckChar(body) {
  // أوزان فردية (أولية نسبياً مع 32) فيُكشف أي خطأ في حرف واحد دائماً
  let s = 0;
  for (let i = 0; i < body.length; i++) s += (WALLET_ALPHA.indexOf(body[i]) + 1) * (2 * i + 3);
  return WALLET_ALPHA[s % WALLET_ALPHA.length];
}
function newWalletNo() {
  const r = require("crypto");
  let body = "BQ";
  for (let i = 0; i < 9; i++) body += WALLET_ALPHA[r.randomInt(0, WALLET_ALPHA.length)];
  return body + walletCheckChar(body);
}
// يعيد الرقم بصيغته القياسية أو null إن كان غير صالح (طول/بادئة/حرف تحقق)
function normWalletNo(raw) {
  const s = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.length !== 12 || !s.startsWith("BQ")) return null;
  for (const ch of s) if (!WALLET_ALPHA.includes(ch)) return null;
  return walletCheckChar(s.slice(0, 11)) === s[11] ? s : null;
}
const dayKeyDZ = () => new Date(Date.now() + 3600000).toISOString().slice(0, 10);

async function ensureWallet(uid) {
  const wref = db.collection("wallets").doc(uid);
  const s = await wref.get();
  if (s.exists) return s.data();
  for (let i = 0; i < 8; i++) {
    const no = newWalletNo(), iref = db.collection("wallet_index").doc(no);
    const out = await db.runTransaction(async (tx) => {
      const [a, b] = await Promise.all([tx.get(wref), tx.get(iref)]);
      if (a.exists) return a.data();
      if (b.exists) return null; // تصادم نادر → نجرّب رقماً آخر
      const w = { no, balance: 0, dayKey: "", daySent: 0, createdAt: FV.serverTimestamp() };
      tx.set(wref, w); tx.set(iref, { uid });
      return { ...w };
    });
    if (out) return out;
  }
  throw new HttpsError("internal", "تعذر إنشاء رقم المحفظة");
}
// الاسم الكامل الحي (من ملف السائق أو الراكب)
async function walletIdentity(uid) {
  const [d, p] = await Promise.all([db.collection("drivers").doc(uid).get(), db.collection("passengers").doc(uid).get()]);
  const dd = d.exists ? d.data() : {}, pd = p.exists ? p.data() : {};
  const name = [dd.name, pd.name].find((n) => String(n || "").trim().split(/\s+/).length >= 2) || dd.name || pd.name || "مستخدم";
  return { name: String(name).trim(), phone: dd.phone || pd.phone || "", tokens: [dd.fcmToken, pd.fcmToken].filter(Boolean), blocked: [dd, pd].some((x) => x.blocked === true || (x.suspendedUntil?.toMillis?.() || 0) > Date.now()) };
}
async function walletNotify(uid, title, body) {
  try { const id = await walletIdentity(uid); await sendToMultiple([...new Set(id.tokens)], title, body, { type: "wallet", screen: "wallet" }); } catch (e) {}
}
async function uidOfWalletNo(no) {
  const s = await db.collection("wallet_index").doc(no).get();
  return s.exists ? s.data().uid : null;
}

exports.walletEnsure = onCall({ region: "europe-west1", maxInstances: 60 }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const w = await ensureWallet(req.auth.uid);
  return { no: w.no, balance: w.balance || 0 };
});
// إنشاء رقم المحفظة تلقائياً عند إنشاء أي حساب جديد
exports.onPassengerWallet = functions.runWith({ maxInstances: 20 }).firestore.document("passengers/{uid}").onCreate((s, c) => ensureWallet(c.params.uid).catch((e) => console.error("wallet create", e.message)));
exports.onDriverWallet = functions.runWith({ maxInstances: 20 }).firestore.document("drivers/{uid}").onCreate((s, c) => ensureWallet(c.params.uid).catch((e) => console.error("wallet create", e.message)));

// عرض سعر جديد من سائق: إشعار فوري للراكب
exports.onNewOffer = functions.runWith({ maxInstances: 20 }).firestore.document("bookings/{bid}/offers/{did}").onCreate(async (snap, ctx) => {
  try {
    const o = snap.data();
    const b = (await db.collection("bookings").doc(ctx.params.bid).get()).data();
    if (!b || b.status !== "pending") return null;
    const p = (await db.collection("passengers").doc(b.passengerId).get()).data();
    if (p?.fcmToken) await sendNotification(p.fcmToken, L3(lg(p), "💬 عرض جديد من سائق", "💬 Nouvelle offre d'un chauffeur", "💬 New offer from a driver"), L3(lg(p), `${o.name || "سائق"} يعرض ${o.price} دج — اقبل أو ارفض خلال ثوانٍ`, `${o.name || "Un chauffeur"} propose ${o.price} DA — acceptez ou refusez vite`, `${o.name || "A driver"} offers ${o.price} DA — accept or decline soon`), { type: "new_offer", bookingId: ctx.params.bid, screen: "app" });
  } catch (e) { console.error("onNewOffer", e.message); }
  return null;
});

// نفس الشخص = ملف واحد: عند اعتماد السائق يُوحَّد اسمه الموثَّق في ملف الراكب (ومحفظته واحدة أصلاً بمعرّف المستخدم)
exports.onDriverApprovedSyncName = functions.runWith({ maxInstances: 10 }).firestore.document("drivers/{uid}").onUpdate(async (chg, ctx) => {
  const a = chg.after.data(), b = chg.before.data();
  if (a.verificationStatus !== "approved" || b.verificationStatus === "approved" || !a.name) return null;
  // شارة «سائق مؤسِّس» لأول 100 سائق يُعتمدون (عدّاد ذرّي)
  if (!a.founder) {
    try {
      const cRef = db.collection("settings").doc("counters");
      await db.runTransaction(async (tx) => {
        const c = await tx.get(cRef); const n = (c.exists ? c.data().founders || 0 : 0);
        if (n >= 100) return;
        tx.set(cRef, { founders: n + 1 }, { merge: true });
        tx.update(chg.after.ref, { founder: true, founderNo: n + 1 });
      });
    } catch (e) { console.error("founder", e.message); }
  }
  try { await db.collection("passengers").doc(ctx.params.uid).set({ uid: ctx.params.uid, name: a.name, phone: a.phone || "", role: "passenger", status: "active" }, { merge: true }); } catch (e) { console.error("sync name", e.message); }
  return null;
});

// بحث برقم المحفظة → الاسم الكامل (لتأكيد المستلم قبل الإرسال)
exports.walletLookup = onCall({ region: "europe-west1", maxInstances: 60 }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  await rateLimit("wl:" + req.auth.uid, 40, 600000, "محاولات بحث كثيرة، حاول بعد قليل");
  const no = normWalletNo(req.data?.no);
  if (!no) throw new HttpsError("invalid-argument", "رقم محفظة غير صالح");
  const uid = await uidOfWalletNo(no);
  if (!uid) throw new HttpsError("not-found", "رقم المحفظة غير موجود");
  const id = await walletIdentity(uid);
  return { name: id.name, self: uid === req.auth.uid };
});

// تحويل بين حسابين: كود الحساب إلزامي + حدود + معاملة ذرّية + منع التكرار
exports.walletTransfer = onCall({ region: "europe-west1", memory: "512MiB", maxInstances: 60 }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const amount = Number(req.data?.amount);
  const note = String(req.data?.note || "").trim().slice(0, 60);
  const idem = String(req.data?.idem || "");
  if (!Number.isInteger(amount) || amount < WALLET_MIN || amount > WALLET_MAX) throw new HttpsError("invalid-argument", `المبلغ بين ${WALLET_MIN} و${WALLET_MAX} دج`);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(idem)) throw new HttpsError("invalid-argument", "طلب غير صالح");
  const toNo = normWalletNo(req.data?.toNo);
  if (!toNo) throw new HttpsError("invalid-argument", "رقم محفظة المستلم غير صالح");
  await rateLimit("wt:" + uid, 10, 3600000, "عدد كبير من التحويلات، حاول لاحقاً");

  await pinLockCheck(uid);
  if (!(await verifyPinFor(uid, req.data?.pin))) { await pinFail(uid); throw new HttpsError("permission-denied", "كود الحساب غير صحيح"); }
  await pinOkReset(uid);

  const toUid = await uidOfWalletNo(toNo);
  if (!toUid) throw new HttpsError("not-found", "رقم المحفظة غير موجود");
  if (toUid === uid) throw new HttpsError("invalid-argument", "لا يمكن التحويل إلى حسابك");
  const [me, to] = await Promise.all([walletIdentity(uid), walletIdentity(toUid)]);
  if (me.blocked) throw new HttpsError("permission-denied", "حسابك موقوف حالياً");
  if (to.blocked) throw new HttpsError("failed-precondition", "حساب المستلم غير متاح حالياً");
  const myW = await ensureWallet(uid);

  const wS = db.collection("wallets").doc(uid), wR = db.collection("wallets").doc(toUid);
  const idemRef = db.collection("wallet_idem").doc(uid + "_" + idem);
  const result = await db.runTransaction(async (tx) => {
    const [ids, s, r] = await Promise.all([tx.get(idemRef), tx.get(wS), tx.get(wR)]);
    if (ids.exists) return { ...ids.data().result, repeated: true };
    if (!s.exists || !r.exists) throw new HttpsError("not-found", "المحفظة غير موجودة");
    const sd = s.data(), today = dayKeyDZ();
    const sent = sd.dayKey === today ? (sd.daySent || 0) : 0;
    if ((sd.balance || 0) < amount) throw new HttpsError("failed-precondition", "رصيدك غير كافٍ");
    if (sent + amount > WALLET_DAY_MAX) throw new HttpsError("resource-exhausted", `تجاوزت حد التحويل اليومي (${WALLET_DAY_MAX} دج)`);
    const newS = (sd.balance || 0) - amount, newR = (r.data().balance || 0) + amount;
    tx.update(wS, { balance: newS, dayKey: today, daySent: sent + amount });
    tx.update(wR, { balance: newR });
    const base = { amount, note, createdAt: FV.serverTimestamp() };
    tx.set(wS.collection("tx").doc(), { ...base, type: "transfer_out", balanceAfter: newS, counterpartyNo: toNo, counterpartyName: to.name });
    tx.set(wR.collection("tx").doc(), { ...base, type: "transfer_in", balanceAfter: newR, counterpartyNo: myW.no, counterpartyName: me.name });
    const res = { ok: true, balance: newS, toName: to.name, amount };
    tx.set(idemRef, { result: res, at: Date.now() });
    return res;
  });
  if (!result.repeated) walletNotify(toUid, "💰 وصلك تحويل", `استلمت ${amount} دج من ${me.name}`);
  return result;
});

// ---- للأدمن: بحث برقم المحفظة → الاسم الكامل ----
exports.adminWalletLookup = onCall({ region: "europe-west1", maxInstances: 20 }, async (req) => {
  if (!isAdminReq(req)) throw new HttpsError("permission-denied", "غير مصرّح");
  const no = normWalletNo(req.data?.no);
  if (!no) throw new HttpsError("invalid-argument", "رقم محفظة غير صالح");
  const uid = await uidOfWalletNo(no);
  if (!uid) throw new HttpsError("not-found", "رقم المحفظة غير موجود");
  await assertWilaya(req, uid);
  const [id, w] = await Promise.all([walletIdentity(uid), db.collection("wallets").doc(uid).get()]);
  return { no, uid, name: id.name, phone: id.phone, balance: w.data()?.balance || 0 };
});
// ---- حذف الحساب من التطبيق (حق المستخدم): بالكود السري، ويُرفض إن كان رصيد المحفظة غير صفر أو في رحلة نشطة ----
// يُمحى كل ما يعرّف الشخص (هاتف، صور وثائق، موقع، توكنات، محادثات الشحن، صندوق الإشعارات، المصادقة)؛
// وتُحفظ فقط سجلات مالية/رحلات مجهولة الهوية للمدة القانونية (دفتر المحفظة يبقى بلا اسم).
exports.deleteMyAccount = onCall({ region: "europe-west1", memory: "512MiB", timeoutSeconds: 120, maxInstances: 10 }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const uid = req.auth.uid;
  if (uid.startsWith("admin_")) throw new HttpsError("permission-denied", "غير مسموح");
  const pin = String(req.data?.pin || "");
  if (req.data?.confirm !== "DELETE" || pin.length < 4) throw new HttpsError("invalid-argument", "أكّد الحذف وأدخل كود الحساب");
  await pinLockCheck(uid);
  if (!(await verifyPinFor(uid, pin))) { await pinFail(uid); throw new HttpsError("invalid-argument", "كود الحساب غير صحيح"); }
  await pinOkReset(uid);
  const w = await db.collection("wallets").doc(uid).get();
  if ((w.exists ? w.data().balance || 0 : 0) > 0) throw new HttpsError("failed-precondition", "رصيد محفظتك غير صفر. استهلكه أو حوّله، أو تواصل مع الدعم قبل الحذف.");
  const [asP, asD, asDs] = await Promise.all([
    db.collection("bookings").where("passengerId", "==", uid).where("status", "in", ["pending", "accepted", "arrived"]).limit(1).get(),
    db.collection("bookings").where("driverId", "==", uid).where("status", "in", ["accepted", "arrived"]).limit(1).get(),
    db.collection("shared_trips").where("driverId", "==", uid).where("status", "in", ["open", "started"]).limit(1).get(),
  ]);
  if (!asP.empty || !asD.empty || !asDs.empty) throw new HttpsError("failed-precondition", "لديك رحلة جارية أو مفتوحة. أنهِها أو ألغِها أولاً.");
  const hadDriver = (await db.collection("drivers").doc(uid).get()).exists;
  // 1) إخفاء الهوية في سجلات الرحلات (نبقي الرحلة للسلامة والنزاعات بلا بيانات تعريفية)
  for (const [field, upd] of [["passengerId", { passengerName: "مستخدم محذوف", passengerPhone: FV.delete(), passengerPhoto: FV.delete() }], ["driverId", { driverInfo: { name: "سائق محذوف" } }]]) {
    for (let i = 0; i < 20; i++) {
      const q = await db.collection("bookings").where(field, "==", uid).limit(200).get();
      const todo = q.docs.filter((d) => !d.data().anonymized);
      if (!todo.length) break;
      const b = db.batch(); todo.forEach((d) => b.update(d.ref, { ...upd, anonymized: true })); await b.commit();
    }
  }
  // 2) محو ما يعرّف الشخص
  await Promise.all([
    db.recursiveDelete(db.collection("topup_chats").doc(uid)),
    db.recursiveDelete(db.collection("users_inbox").doc(uid)),
    db.recursiveDelete(db.collection("drivers").doc(uid)),
    db.recursiveDelete(db.collection("passengers").doc(uid)),
    db.collection("driver_locs").doc(uid).delete(),
    db.collection("sessions").doc(uid).delete(),
    db.collection("user_secrets").doc(uid).delete(),
    db.collection("pin_attempts").doc(uid).delete(),
    db.collection("admin_views").where("targetUid", "==", uid).get().then((q) => Promise.all(q.docs.map((d) => d.ref.update({ targetName: "محذوف" })))),
  ]);
  // 3) المحفظة: تُغلق (يبقى دفتر الحركات المجهول للمدة القانونية)
  if (w.exists) await w.ref.set({ closed: true, closedAt: FV.serverTimestamp(), balance: 0 }, { merge: true });
  await db.collection("deleted_accounts").doc(uid).set({ at: FV.serverTimestamp(), hadDriver, via: "app" });
  try { await admin.auth().deleteUser(uid); } catch (e) { console.error("deleteUser", uid, e.message); }
  return { ok: true };
});

// ---- للأدمن: «ملف المستخدم» — أقل صلاحية ممكنة + سجل لكل اطلاع ----
// - الأدمن الثانوي: مستخدمو ولاياته فقط (assertWilaya). المدير الرئيسي: الجميع.
// - الهاتف مخفي افتراضياً؛ كشفه يتطلب سبباً ويُسجَّل.
// - الموقع لا يظهر إلا في حالات مشروعة يتحقق منها الخادم: سائق متصل ومعتمد، راكب في رحلة نشطة، أو بلاغ SOS غير محلول.
const maskPhone = (p) => { const d = String(p || ""); return d.length > 6 ? d.slice(0, 5) + "••••" + d.slice(-2) : "••••"; };
exports.adminUserView = onCall({ region: "europe-west1", maxInstances: 10 }, async (req) => {
  if (!isAdminReq(req)) throw new HttpsError("permission-denied", "غير مصرّح");
  await rateLimit("auv:" + req.auth.uid, 120, 3600000, "طلبات كثيرة، حاول لاحقاً");
  const q = String(req.data?.q || "").trim();
  const reason = String(req.data?.reason || "").trim().slice(0, 200);
  const wantPhone = req.data?.reveal === true, wantLoc = req.data?.location === true;
  if (!q) throw new HttpsError("invalid-argument", "أدخل رقم الهاتف أو رقم المحفظة");
  if ((wantPhone || wantLoc) && reason.length < 5) throw new HttpsError("invalid-argument", "اكتب سبب الاطلاع (5 أحرف على الأقل)");
  let uid = "";
  if (/^bq/i.test(q)) { const no = normWalletNo(q); if (no) uid = (await uidOfWalletNo(no)) || ""; }
  else if (/^[+\d\s]{8,16}$/.test(q)) { try { uid = (await admin.auth().getUserByPhoneNumber(normalizePhone(q))).uid; } catch (e) {} }
  else if (q.length >= 20 && q.length <= 128) uid = q;
  if (!uid) throw new HttpsError("not-found", "لم يُعثر على المستخدم");
  await assertWilaya(req, uid);
  const [dS, pS, wS] = await Promise.all([db.collection("drivers").doc(uid).get(), db.collection("passengers").doc(uid).get(), db.collection("wallets").doc(uid).get()]);
  if (!dS.exists && !pS.exists) throw new HttpsError("not-found", "لم يُعثر على المستخدم");
  const d = dS.exists ? dS.data() : {}, p = pS.exists ? pS.data() : {};
  const id = await walletIdentity(uid);
  const out = {
    uid, name: id.name, phone: wantPhone ? id.phone : maskPhone(id.phone), phoneRevealed: wantPhone,
    wilaya: d.wilaya || "", hasDriver: dS.exists, hasPassenger: pS.exists,
    verificationStatus: dS.exists ? (d.verificationStatus || "none") : null,
    blocked: !!(d.blocked || p.blocked), status: d.status || p.status || "",
    driver: dS.exists ? { car: `${d.carBrand || ""} ${d.carModel || ""} ${d.carYear || ""}`.trim(), plate: d.plateNumber || "", online: d.isOnline === true, rating: d.rating || 0, totalRides: d.totalRides || 0 } : null,
    passenger: pS.exists ? { rating: p.rating || 0, totalRides: p.totalRides || 0 } : null,
    wallet: wS.exists ? { no: wS.data().no, balance: wS.data().balance || 0 } : null,
    createdAt: (d.createdAt || p.createdAt)?.toMillis?.() || null,
    location: null, locationNote: "",
  };
  let locShown = "";
  if (wantLoc) {
    if (dS.exists && d.isOnline === true && d.verificationStatus === "approved" && d.location?.lat) {
      out.location = { lat: d.location.lat, lng: d.location.lng, who: "driver" }; locShown = "driver_online";
    } else {
      const since = Date.now() - 2 * 3600000;
      const [bk, sos] = await Promise.all([
        db.collection("bookings").where("passengerId", "==", uid).where("status", "in", ["accepted", "arrived"]).limit(1).get(),
        db.collection("sos_alerts").where("passengerId", "==", uid).where("resolved", "==", false).limit(3).get(),
      ]);
      const sosOk = sos.docs.find((x) => (x.data().createdAt?.toMillis?.() || 0) > since);
      if (sosOk && sosOk.data().location?.lat) { out.location = { lat: sosOk.data().location.lat, lng: sosOk.data().location.lng, who: "sos" }; locShown = "sos"; }
      else if (!bk.empty) {
        const b = bk.docs[0].data(); const dr = b.driverId ? await db.collection("drivers").doc(b.driverId).get() : null;
        const l = dr?.exists ? dr.data().location : null;
        if (l?.lat) { out.location = { lat: l.lat, lng: l.lng, who: "active_trip" }; locShown = "active_trip"; }
        out.trip = { status: b.status, from: b.originText || "", to: b.destText || "" };
      }
    }
    if (!out.location) out.locationNote = "لا مسوّغ لعرض الموقع الآن: يظهر فقط للسائق المتصل، أو للراكب أثناء رحلة نشطة أو بلاغ طوارئ.";
  }
  await db.collection("admin_views").add({
    adminUid: req.auth.uid, adminName: req.auth.token.email || req.auth.token.name || req.auth.uid, targetUid: uid, targetName: id.name,
    phoneRevealed: wantPhone, locationRequested: wantLoc, locationShown: locShown, reason, at: FV.serverTimestamp(),
  });
  return out;
});
// ---- للأدمن: شحن (أو تصحيح بالخصم للمدير الرئيسي فقط) ----
exports.adminWalletTopUp = onCall({ region: "europe-west1", maxInstances: 20 }, async (req) => {
  if (!isAdminReq(req)) throw new HttpsError("permission-denied", "غير مصرّح");
  const sup = isSuperReq(req);
  const kind = req.data?.kind === "debit" ? "debit" : "credit";
  if (kind === "debit" && !sup) throw new HttpsError("permission-denied", "الخصم للمدير الرئيسي فقط");
  const amount = Number(req.data?.amount);
  const max = sup ? WALLET_ADMIN_MAX : WALLET_SUBADMIN_MAX;
  if (!Number.isInteger(amount) || amount < 1 || amount > max) throw new HttpsError("invalid-argument", `المبلغ بين 1 و${max} دج`);
  const note = String(req.data?.note || "").trim().slice(0, 80);
  const idem = String(req.data?.idem || "");
  if (!/^[A-Za-z0-9-]{8,64}$/.test(idem)) throw new HttpsError("invalid-argument", "طلب غير صالح");
  const no = normWalletNo(req.data?.no);
  if (!no) throw new HttpsError("invalid-argument", "رقم محفظة غير صالح");
  await rateLimit("wa:" + req.auth.uid, 80, 3600000, "عمليات كثيرة، حاول لاحقاً");
  const uid = await uidOfWalletNo(no);
  if (!uid) throw new HttpsError("not-found", "رقم المحفظة غير موجود");
  await assertWilaya(req, uid);
  const id = await walletIdentity(uid);
  const who = req.auth.token.email || req.auth.uid;
  const wref = db.collection("wallets").doc(uid), idemRef = db.collection("wallet_idem").doc("adm_" + req.auth.uid + "_" + idem);
  const fref = db.collection("admin_float").doc(req.auth.uid);
  const res = await db.runTransaction(async (tx) => {
    const [ids, w, fl] = await Promise.all([tx.get(idemRef), tx.get(wref), sup ? Promise.resolve(null) : tx.get(fref)]);
    if (ids.exists) return { ...ids.data().result, repeated: true };
    const bal = w.data()?.balance || 0;
    if (kind === "debit" && bal < amount) throw new HttpsError("failed-precondition", "رصيد الحساب أقل من المبلغ");
    let floatLeft = null;
    if (!sup) {
      // الأدمن الثانوي يشحن من رصيده المحدود الذي منحه إياه المدير الرئيسي
      const fb = fl.exists ? (fl.data().balance || 0) : 0;
      if (fb < amount) throw new HttpsError("failed-precondition", `رصيدك لدى الإدارة (${fb} دج) لا يكفي لهذه العملية`);
      floatLeft = fb - amount;
      tx.update(fref, { balance: floatLeft, spent: (fl.data().spent || 0) + amount, updatedAt: FV.serverTimestamp() });
    }
    const nb = kind === "credit" ? bal + amount : bal - amount;
    tx.update(wref, { balance: nb });
    tx.set(wref.collection("tx").doc(), { type: kind === "credit" ? "topup" : "admin_debit", amount, note, by: who, balanceAfter: nb, createdAt: FV.serverTimestamp() });
    tx.set(db.collection("admin_actions").doc(), { adminName: who, targetId: uid, targetType: "wallet", targetName: id.name, action: kind === "credit" ? "wallet_credit" : "wallet_debit", amount, reason: note, walletNo: no, createdAt: FV.serverTimestamp() });
    const out = { ok: true, balance: nb, name: id.name, amount, kind, floatLeft };
    tx.set(idemRef, { result: out, at: Date.now() });
    return out;
  });
  if (!res.repeated && kind === "credit") {
    walletNotify(uid, "💰 تم شحن محفظتك", `أُضيف ${amount} دج إلى رصيدك`);
    if (req.data?.chat === true) {
      try {
        await topupPost(uid, { from: "system", text: `✅ تم شحن ${amount} دج في محفظتك. رصيدك الآن ${res.balance} دج` }, "user");
        await db.collection("topup_chats").doc(uid).set({ lastCreditAt: FV.serverTimestamp(), needsAttention: false }, { merge: true });
      } catch (e) {}
    }
  }
  return res;
});

// ---- المدير الرئيسي يمنح/يسحب رصيداً من حساب أدمن ثانوي (لمحاسبته لاحقاً) ----
exports.adminFloatGrant = onCall({ region: "europe-west1", maxInstances: 5 }, async (req) => {
  if (!isSuperReq(req)) throw new HttpsError("permission-denied", "للمدير الرئيسي فقط");
  const aid = String(req.data?.adminUid || "");
  if (!/^admin_[A-Za-z0-9_-]{4,40}$/.test(aid)) throw new HttpsError("invalid-argument", "أدمن غير صالح");
  const delta = Number(req.data?.delta);
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 5000000) throw new HttpsError("invalid-argument", "مبلغ غير صالح");
  const idem = String(req.data?.idem || "");
  if (!/^[A-Za-z0-9-]{8,64}$/.test(idem)) throw new HttpsError("invalid-argument", "طلب غير صالح");
  const note = String(req.data?.note || "").trim().slice(0, 80);
  const ad = await db.collection("admins").doc(aid.slice(6)).get();
  if (!ad.exists) throw new HttpsError("not-found", "الأدمن غير موجود");
  const fref = db.collection("admin_float").doc(aid), iref = db.collection("wallet_idem").doc("flt_" + idem);
  const out = await db.runTransaction(async (tx) => {
    const [i, f] = await Promise.all([tx.get(iref), tx.get(fref)]);
    if (i.exists) return i.data().result;
    const d = f.exists ? f.data() : { balance: 0, granted: 0, spent: 0 };
    const nb = (d.balance || 0) + delta;
    if (nb < 0) throw new HttpsError("failed-precondition", "لا يمكن أن يصبح الرصيد سالباً");
    tx.set(fref, { balance: nb, granted: (d.granted || 0) + (delta > 0 ? delta : 0), spent: d.spent || 0, name: ad.data().name || "", updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.set(db.collection("admin_actions").doc(), { adminName: req.auth.token.email || req.auth.uid, targetId: aid, targetType: "admin_float", targetName: ad.data().name || "", action: delta > 0 ? "float_grant" : "float_take", amount: Math.abs(delta), reason: note, createdAt: FV.serverTimestamp() });
    const r = { ok: true, balance: nb };
    tx.set(iref, { result: r, at: Date.now() });
    return r;
  });
  return out;
});

// ============================================================
// ==========  محادثة طلبات الشحن (مستخدم ↔ الإدارة) ==========
// ============================================================
// topup_chats/{uid}            : {name, phone, walletNo, lastText, lastAt, lastFrom, unreadAdmin, unreadUser}
// topup_chats/{uid}/msgs/{id}  : {from:user|admin|system, text, img?, adminName?, createdAt}
// الكتابة من الخادم فقط (تحقق + حدّ معدّل + حجم الصورة)؛ القراءة لصاحب المحادثة والأدمن.
// ---- المسؤولية حسب الولاية: كل أدمن ثانوي مرتبط بولاية أو أكثر (admins/{id}.wilayas) ----
const normWil = (w) => { const m = String(w || "").match(/^\s*(\d{1,2})/); if (!m) return ""; const n = +m[1]; return n >= 1 && n <= 58 ? String(n).padStart(2, "0") : ""; };
async function adminsForWilaya(code) {
  if (!code) return [];
  const s = await db.collection("admins").where("wilayas", "array-contains", code).limit(60).get();
  return s.docs.filter((d) => d.data().approved === true).map((d) => "admin_" + d.id);
}
async function subAdminWilayas(req) {
  const d = await db.collection("admins").doc(String(req.auth.uid).replace(/^admin_/, "")).get();
  if (!d.exists || d.data().approved !== true) return [];
  return (d.data().wilayas || []).map(normWil).filter(Boolean);
}
async function userWilaya(uid) {
  const [t, d] = await Promise.all([db.collection("topup_chats").doc(uid).get(), db.collection("drivers").doc(uid).get()]);
  return normWil(t.exists ? t.data().wilaya : "") || normWil(d.exists ? d.data().wilaya : "");
}
// المدير الرئيسي: الجميع. الأدمن الثانوي: فقط مستخدمو ولاياته.
async function assertWilaya(req, uid) {
  if (isSuperReq(req)) return;
  const [mine, w] = await Promise.all([subAdminWilayas(req), userWilaya(uid)]);
  if (!w) throw new HttpsError("permission-denied", "لم يحدّد هذا المستخدم ولايته بعد — يتولاه المدير الرئيسي");
  if (!mine.includes(w)) throw new HttpsError("permission-denied", "هذا المستخدم خارج الولايات المسؤول عنها");
}
async function topupPost(uid, m, toward) {
  const tref = db.collection("topup_chats").doc(uid);
  const mref = tref.collection("msgs").doc();
  const text = String(m.text || "").trim().slice(0, 600);
  const img = m.img ? String(m.img) : "";
  const doc = { from: m.from, text, createdAt: FV.serverTimestamp() };
  if (img) doc.img = img;
  if (m.adminName) doc.adminName = String(m.adminName).slice(0, 60);
  await mref.set(doc);
  const lastText = text || (img ? "📷 صورة" : "");
  const upd = { lastText: lastText.slice(0, 80), lastAt: FV.serverTimestamp(), lastFrom: m.from };
  if (toward === "admin") upd.unreadAdmin = FV.increment(1); else if (m.from !== "system") upd.unreadUser = FV.increment(1); // رسالة «تم الشحن» لا تترك شارة مزعجة: الرصيد نفسه يظهر في المحفظة
  if (m.from === "user") upd.status = "open";
  await tref.set(upd, { merge: true });
  return mref.id;
}
exports.topupSend = onCall({ region: "europe-west1", memory: "256MiB", maxInstances: 30 }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const uid = req.auth.uid;
  if (uid.startsWith("admin_")) throw new HttpsError("permission-denied", "غير مسموح");
  await rateLimit("tp:" + uid, 40, 3600000, "رسائل كثيرة، حاول لاحقاً");
  const text = String(req.data?.text || "").trim();
  const img = req.data?.imageB64 ? String(req.data.imageB64) : "";
  if (!text && !img) throw new HttpsError("invalid-argument", "اكتب رسالة أو أرفق صورة");
  if (img && (!/^data:image\/(jpeg|png|webp);base64,/.test(img) || img.length > 200000)) throw new HttpsError("invalid-argument", "صورة غير صالحة أو كبيرة");
  const [w, id, cur] = await Promise.all([ensureWallet(uid), walletIdentity(uid), userWilaya(uid)]);
  const wil = normWil(req.data?.wilaya) || cur;
  if (!wil) throw new HttpsError("invalid-argument", "اختر ولايتك أولاً");
  const admins = await adminsForWilaya(wil);
  await db.collection("topup_chats").doc(uid).set({ uid, name: id.name, phone: id.phone, walletNo: w.no, wilaya: wil, admins }, { merge: true });
  const mid = await topupPost(uid, { from: "user", text, img }, "admin");
  await notifyAdmins(admins, "🧾 طلب شحن جديد", `${id.name}: ${text ? text.slice(0, 60) : "📷 صورة وصل"}`, { type: "topup" });
  return { ok: true, id: mid };
});
exports.topupAdminSend = onCall({ region: "europe-west1", memory: "256MiB", maxInstances: 20 }, async (req) => {
  if (!isAdminReq(req)) throw new HttpsError("permission-denied", "غير مصرّح");
  await rateLimit("tpa:" + req.auth.uid, 300, 3600000, "رسائل كثيرة");
  const uid = String(req.data?.uid || "");
  if (!uid || uid.startsWith("admin_") || uid.length > 128) throw new HttpsError("invalid-argument", "مستخدم غير صالح");
  const text = String(req.data?.text || "").trim();
  const img = req.data?.imageB64 ? String(req.data.imageB64) : "";
  if (!text && !img) throw new HttpsError("invalid-argument", "اكتب رسالة");
  if (img && (!/^data:image\/(jpeg|png|webp);base64,/.test(img) || img.length > 200000)) throw new HttpsError("invalid-argument", "صورة غير صالحة");
  const t = await db.collection("topup_chats").doc(uid).get();
  if (!t.exists) throw new HttpsError("not-found", "لا توجد محادثة");
  await assertWilaya(req, uid);
  await topupPost(uid, { from: "admin", text, img, adminName: "الإدارة" }, "user");
  walletNotify(uid, "💬 رد من الإدارة", text ? text.slice(0, 90) : "📷 صورة");
  return { ok: true };
});
// المستخدم يُنهي العملية: «تمت بنجاح» → تُمسح رسائل الجلسة وصور الوصولات من التخزين (تبقى نصوص مؤرشفة للإدارة)،
// «فشلت» → تذكير فوري للإدارة. لا يُسمح بالنجاح قبل أن تؤكد الإدارة الشحن فعلاً.
exports.topupResolve = onCall({ region: "europe-west1", memory: "256MiB", maxInstances: 20 }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const uid = req.auth.uid;
  if (uid.startsWith("admin_")) throw new HttpsError("permission-denied", "غير مسموح");
  const ok = req.data?.outcome === "ok";
  const tref = db.collection("topup_chats").doc(uid);
  const t = await tref.get();
  if (!t.exists) throw new HttpsError("not-found", "لا توجد محادثة");
  const T = t.data();
  if (!ok) {
    await rateLimit("tpf:" + uid, 4, 3600000, "أرسلت تذكيرات كثيرة، انتظر قليلاً");
    await topupPost(uid, { from: "user", text: "⚠️ أبلغ المستخدم أن الرصيد لم يصله بعد — يرجى استكمال الإجراء" }, "admin");
    await tref.set({ needsAttention: true }, { merge: true });
    await notifyAdmins(T.admins || [], "⚠️ شحن لم يكتمل", `${T.name || "مستخدم"} يقول إن الرصيد لم يصله`, { type: "topup" });
    return { ok: true, outcome: "fail" };
  }
  if (!T.lastCreditAt) throw new HttpsError("failed-precondition", "لم تؤكد الإدارة الشحن بعد");
  let n = 0;
  for (let i = 0; i < 10; i++) {
    const snap = await tref.collection("msgs").orderBy("createdAt", "desc").limit(200).get();
    const live = snap.docs.filter((d) => d.data().archived !== true);
    if (!live.length) break;
    const batch = db.batch();
    live.forEach((d) => batch.update(d.ref, { archived: true, archivedAt: FV.serverTimestamp(), img: FV.delete() }));
    await batch.commit();
    n += live.length;
  }
  await tref.set({ status: "closed", closedAt: FV.serverTimestamp(), unreadUser: 0, unreadAdmin: 0, needsAttention: false, lastCreditAt: FV.delete(), lastText: "✅ اكتملت العملية", lastAt: FV.serverTimestamp(), lastFrom: "system" }, { merge: true });
  return { ok: true, outcome: "ok", cleared: n };
});
exports.topupRead = onCall({ region: "europe-west1", maxInstances: 30 }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "سجّل الدخول");
  const asAdmin = isAdminReq(req);
  const uid = asAdmin ? String(req.data?.uid || "") : req.auth.uid;
  if (!uid) throw new HttpsError("invalid-argument", "مستخدم غير صالح");
  const ref = db.collection("topup_chats").doc(uid);
  if (!(await ref.get()).exists) return { ok: true };
  if (asAdmin) await assertWilaya(req, uid);
  await ref.set(asAdmin ? { unreadAdmin: 0 } : { unreadUser: 0 }, { merge: true });
  return { ok: true };
});
// ---- للمدير الرئيسي: إنشاء أرقام محافظ للحسابات القديمة (دفعات) ----
exports.adminWalletBackfill = onCall({ region: "europe-west1", timeoutSeconds: 300, maxInstances: 2 }, async (req) => {
  if (!isSuperReq(req)) throw new HttpsError("permission-denied", "للمدير الرئيسي فقط");
  const col = req.data?.col === "drivers" ? "drivers" : "passengers";
  let q = db.collection(col).orderBy(admin.firestore.FieldPath.documentId()).limit(200);
  if (req.data?.after) q = q.startAfter(String(req.data.after));
  const snap = await q.get();
  let made = 0;
  for (const d of snap.docs) { const had = (await db.collection("wallets").doc(d.id).get()).exists; if (!had) { await ensureWallet(d.id); made++; } }
  return { done: snap.size < 200, last: snap.docs.length ? snap.docs[snap.docs.length - 1].id : null, made, scanned: snap.size };
});

// ============================================================
// ==========  إشعارات الأدمن الجماعية (نص / صورة / فيديو)  =====
// ============================================================
// announcements/{id}        : للجميع/الركاب/السائقين (يقرؤها كل مسجّل، تُعرض داخل التطبيق)
// users_inbox/{uid}/msgs/{id}: لقائمة محددة (خاصة بصاحبها)
// announcement_media/{id}   : صورة مضغوطة (base64)
// broadcast_jobs/{id}       : مهمة الإرسال (خادم) → trigger يرسل FCM على دفعات
const isHttps = (u) => { try { return new URL(String(u)).protocol === "https:"; } catch (e) { return false; } };
exports.adminBroadcast = onCall({ region: "europe-west1", memory: "512MiB", timeoutSeconds: 120, maxInstances: 5 }, async (req) => {
  if (!isSuperReq(req)) throw new HttpsError("permission-denied", "للمدير الرئيسي فقط");
  await rateLimit("bc:" + req.auth.uid, 30, 3600000, "إرسالات كثيرة، حاول لاحقاً");
  const title = String(req.data?.title || "").trim().slice(0, 80);
  const body = String(req.data?.body || "").trim().slice(0, 500);
  if (!title && !body) throw new HttpsError("invalid-argument", "اكتب عنواناً أو نصاً");
  const audience = ["all", "passengers", "drivers", "list"].includes(req.data?.audience) ? req.data.audience : null;
  if (!audience) throw new HttpsError("invalid-argument", "اختر الفئة");
  const videoUrl = req.data?.videoUrl ? String(req.data.videoUrl).trim() : "";
  if (videoUrl && !isHttps(videoUrl)) throw new HttpsError("invalid-argument", "رابط الفيديو يجب أن يبدأ بـ https");
  const img = req.data?.imageB64 ? String(req.data.imageB64) : "";
  if (img && (!img.startsWith("data:image/") || img.length > 120000)) throw new HttpsError("invalid-argument", "صورة غير صالحة أو كبيرة");

  let uids = null, unresolved = [];
  if (audience === "list") {
    const entries = [...new Set((Array.isArray(req.data?.entries) ? req.data.entries : []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 500);
    if (!entries.length) throw new HttpsError("invalid-argument", "أضف أرقام هواتف أو أرقام محافظ");
    const set = new Set();
    const phones = [];
    for (const e of entries) {
      const no = normWalletNo(e);
      if (no) { const u = await uidOfWalletNo(no); if (u) set.add(u); else unresolved.push(e); continue; }
      const ph = normalizePhone(e);
      if (ph) phones.push({ e, ph }); else unresolved.push(e);
    }
    for (let i = 0; i < phones.length; i += 100) {
      const chunk = phones.slice(i, i + 100);
      const r = await admin.auth().getUsers(chunk.map((x) => ({ phoneNumber: x.ph })));
      r.users.forEach((u) => set.add(u.uid));
      r.notFound.forEach((n) => unresolved.push(n.phoneNumber));
    }
    uids = [...set];
    if (!uids.length) throw new HttpsError("not-found", "لم يُعثر على أي حساب من القائمة");
  }

  const ref = db.collection("broadcast_jobs").doc();
  const id = ref.id, ts = FV.serverTimestamp();
  const content = { title, body, videoUrl: videoUrl || null, hasImage: !!img, createdAt: ts };
  if (img) await db.collection("announcement_media").doc(id).set({ img });
  if (audience === "list") {
    for (let i = 0; i < uids.length; i += 400) {
      const b = db.batch();
      uids.slice(i, i + 400).forEach((u) => b.set(db.collection("users_inbox").doc(u).collection("msgs").doc(id), content));
      await b.commit();
    }
  } else {
    await db.collection("announcements").doc(id).set({ ...content, audience });
  }
  await ref.set({ audience, title, body, uids: uids || null, status: "queued", sent: 0, failed: 0, createdBy: req.auth.token.email || req.auth.uid, createdAt: ts });
  return { id, targeted: uids ? uids.length : null, unresolved };
});

exports.runBroadcast = functions.runWith({ timeoutSeconds: 540, memory: "1GB", maxInstances: 3 }).firestore
  .document("broadcast_jobs/{id}").onCreate(async (snap, ctx) => {
    const job = snap.data(), id = ctx.params.id, ref = snap.ref;
    const t0 = Date.now();
    await ref.update({ status: "sending", startedAt: FV.serverTimestamp() });
    let sent = 0, failed = 0;
    const push = async (tokens) => {
      if (!tokens.length) return;
      const r = await messaging.sendEachForMulticast({
        tokens,
        notification: { title: job.title || "AL-BURAQ", body: job.body || "" },
        data: { type: "announcement", annId: id, screen: "home" },
        android: { priority: "high", notification: { channelId: "alburaq_channel", sound: "default", icon: "ic_notification" } },
        webpush: { notification: { icon: "/logo192.png", badge: "/logo192.png" }, fcmOptions: { link: "https://alburaqtaxi.com" } },
      });
      sent += r.successCount; failed += r.failureCount;
    };
    try {
      if (job.uids) {
        const toks = new Set();
        for (let i = 0; i < job.uids.length; i += 200) {
          const refs = [];
          job.uids.slice(i, i + 200).forEach((u) => { refs.push(db.collection("drivers").doc(u), db.collection("passengers").doc(u)); });
          (await db.getAll(...refs)).forEach((s) => { const t = s.exists && s.data().fcmToken; if (t) toks.add(t); });
        }
        const all = [...toks];
        for (let i = 0; i < all.length; i += 500) await push(all.slice(i, i + 500));
      } else {
        const cols = job.audience === "passengers" ? ["passengers"] : job.audience === "drivers" ? ["drivers"] : ["passengers", "drivers"];
        for (const col of cols) {
          let last = null;
          for (;;) {
            if (Date.now() - t0 > 500000) { await ref.update({ status: "partial", sent, failed, note: "انتهى الوقت قبل إكمال كل المستخدمين" }); return; }
            let q = db.collection(col).orderBy("fcmToken").select("fcmToken").limit(500);
            if (last) q = q.startAfter(last);
            const page = await q.get();
            if (page.empty) break;
            await push(page.docs.map((d) => d.data().fcmToken).filter(Boolean));
            last = page.docs[page.docs.length - 1];
            if (page.size < 500) break;
          }
        }
      }
      await ref.update({ status: "done", sent, failed, finishedAt: FV.serverTimestamp() });
    } catch (e) {
      console.error("broadcast failed", e);
      await ref.update({ status: "error", sent, failed, error: String(e.message || e).slice(0, 200) });
    }
  });
