/**
 * mail 컬렉션에 문서가 생기면 실제로 메일을 보낸다.
 *
 * Firebase 'Trigger Email' 확장이 하던 일을 직접 한다.
 * 확장을 쓰지 않는 이유 — Firebase Extensions 가 2027-03-31 에 종료된다.
 * 그때 다시 갈아엎느니 처음부터 우리 코드로 둔다.
 *
 * 문서 형식 (확장과 같게 맞춰 두었다)
 *   { to: ["주소"], message: { subject, text, html? }, from? }
 *
 * 처리 결과는 같은 문서의 delivery 필드에 남긴다. 조용히 실패하지 않게.
 */
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { logger } from 'firebase-functions';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import nodemailer from 'nodemailer';

const SMTP_PASSWORD = defineSecret('BREVO_SMTP_PASSWORD');

const SMTP_HOST = 'smtp-relay.brevo.com';
const SMTP_PORT = 587;
const SMTP_USER = 'bb7fe3001@smtp-brevo.com';

// 실제 발신 주소는 config/notify 의 from 필드에서 읽는다.
// 2026-10-09 도메인 인증 완료 후 answer@kalds.org 로 전환함.
// 아래 값은 그 문서를 못 읽었을 때만 쓰는 최후 수단이다.
const FALLBACK_FROM = '부신백질이영양증(ALD) 정보 <answer@kalds.org>';

const REGION = 'asia-northeast3';

async function makeTransport() {
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: false,          // 587 은 STARTTLS
    auth: { user: SMTP_USER, pass: SMTP_PASSWORD.value() },
  });
}

async function fromAddress(db) {
  try {
    const cfg = await db.doc('config/notify').get();
    const v = cfg.exists ? cfg.get('from') : null;
    return (typeof v === 'string' && v.includes('@')) ? v : FALLBACK_FROM;
  } catch {
    return FALLBACK_FROM;
  }
}

export const sendQueuedMail = onDocumentCreated(
  { document: 'mail/{id}', region: REGION, secrets: [SMTP_PASSWORD] },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const d = snap.data() || {};

    const to = Array.isArray(d.to) ? d.to.filter(Boolean) : [];
    const subject = d.message?.subject;
    const text = d.message?.text;

    if (!to.length || !subject || !text) {
      logger.error('메일 문서 형식이 맞지 않습니다', { id: snap.id });
      await snap.ref.set({
        delivery: { state: 'ERROR', error: 'to/subject/text 가 필요합니다',
                    endTime: FieldValue.serverTimestamp() },
      }, { merge: true });
      return;
    }

    const db = getFirestore();
    try {
      const transport = await makeTransport();
      const info = await transport.sendMail({
        from: d.from || (await fromAddress(db)),
        to: to.join(', '),
        subject,
        text,
        ...(d.message.html ? { html: d.message.html } : {}),
      });
      logger.info('발송 완료', { id: snap.id, to: to.length, messageId: info.messageId });
      await snap.ref.set({
        delivery: { state: 'SUCCESS', messageId: info.messageId || null,
                    endTime: FieldValue.serverTimestamp() },
      }, { merge: true });
    } catch (e) {
      logger.error('발송 실패', { id: snap.id, err: String(e) });
      await snap.ref.set({
        delivery: { state: 'ERROR', error: String(e?.message || e),
                    endTime: FieldValue.serverTimestamp() },
      }, { merge: true });
    }
  },
);

/**
 * 월 1회 자체 점검 발송.
 *
 * Brevo SMTP 키는 90일 동안 발송이 없으면 만료된다. 문의가 뜸한 달이
 * 이어지면 키가 조용히 죽고, 정작 필요할 때 알림이 안 온다.
 * 한 달에 한 통 보내서 키를 살려두고, 발송 경로가 살아 있는지도 확인한다.
 */
export const monthlyMailHeartbeat = onSchedule(
  { schedule: '0 9 1 * *', timeZone: 'Asia/Seoul', region: REGION },
  async () => {
    const db = getFirestore();
    const cfg = await db.doc('config/notify').get();
    const to = (cfg.exists && Array.isArray(cfg.get('to'))) ? cfg.get('to') : [];
    if (!to.length) { logger.warn('수신자가 없어 점검 발송을 건너뜁니다'); return; }

    await db.collection('mail').add({
      to: [to[0]],   // 점검이므로 한 명에게만
      createdAt: FieldValue.serverTimestamp(),
      message: {
        subject: '[kalds.org] 월간 메일 점검',
        text:
          '메일 발송 경로가 정상입니다.\n\n' +
          '이 메일은 한 달에 한 번 자동으로 보냅니다.\n' +
          'Brevo SMTP 키가 90일 무발송으로 만료되는 것을 막고,\n' +
          '발송이 살아 있는지 확인하기 위한 것입니다.\n\n' +
          '이 메일이 오지 않는 달이 있으면 발송에 문제가 생긴 것입니다.\n' +
          'https://kalds.org/admin',
      },
    });
    logger.info('월간 점검 메일을 큐에 넣었습니다');
  },
);

/**
 * 보낸 메일 사본을 30일 뒤에 지운다.
 *
 * 이 컬렉션의 문서에는 문의하신 분의 호칭·연락처와 문의 내용이 그대로
 * 들어 있다(알림 메일은 앞 600자, 답변 메일은 전문을 인용한다).
 * 사이트에는 "요청하시면 삭제해 드리며", "답변이 끝난 문의는 정기적으로
 * 삭제합니다" 라고 적어 두었는데, 사본은 지워지지 않고 계속 쌓였다.
 * 적어 둔 대로 맞춘다.
 *
 * 30일을 둔 이유 — 발송 실패(delivery.state === 'ERROR')를 나중에라도
 * 알아볼 수 있는 기간은 남겨 둔다. 답변을 보냈다는 기록 자체는
 * submissions 의 notified 필드에 남으므로 사본이 없어도 잃지 않는다.
 */
export const purgeOldMail = onSchedule(
  { schedule: '30 4 * * *', timeZone: 'Asia/Seoul', region: REGION },
  async () => {
    const db = getFirestore();
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    // 문서 ID 순서로 전부 훑는다.
    //
    // createdAt 으로 거르지 않고 전부 보는 이유 — 이 기능을 넣기 전에
    // 쌓인 사본에는 createdAt 이 아예 없다. where('createdAt','<',...) 는
    // 그 문서들을 한 건도 집지 못해, 정작 가장 오래된 것이 영영 남는다.
    // 날짜는 createdAt → delivery.endTime 순으로 보고, 둘 다 없으면
    // 그 시절 사본이므로 지운다.
    const PAGE = 300;
    let removed = 0, scanned = 0, after = null;
    for (;;) {
      let q = db.collection('mail').orderBy('__name__').limit(PAGE);
      if (after) q = q.startAfter(after);
      const snap = await q.get();
      if (snap.empty) break;
      scanned += snap.size;
      after = snap.docs[snap.docs.length - 1];

      const old = snap.docs.filter((d) => {
        const m = d.data() || {};
        const t = m.createdAt?.toDate?.() ?? m.delivery?.endTime?.toDate?.() ?? null;
        return t === null || t < cutoff;
      });
      if (old.length) {
        const batch = db.batch();
        old.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        removed += old.length;
      }
      if (snap.size < PAGE) break;
    }

    logger.info(`메일 사본 점검: ${scanned}건 확인, ${removed}건 삭제 (기준 30일)`);
  },
);
