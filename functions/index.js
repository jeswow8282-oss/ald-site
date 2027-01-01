/**
 * 새 문의가 저장되면 관리자에게 알림 메일을 보낸다.
 *
 * 왜 서버에서 하나 — 클라이언트가 직접 메일 큐에 넣게 하면 누구나 우리
 * 계정으로 아무 주소에나 메일을 보낼 수 있다. 그래서 문의 저장을 신호로
 * 삼아 서버에서만 큐에 넣는다.
 *
 * 실제 발송은 Firebase 'Trigger Email from Firestore' 확장이 맡는다.
 * 이 함수는 mail 컬렉션에 문서를 하나 만들 뿐이다.
 *
 * 받는 사람은 Firestore 의 config/notify 문서에서 읽는다.
 * 코드에 적지 않는 이유는 이 저장소가 공개이기 때문이다.
 *   config/notify = { to: ["주소1", "주소2"] }
 */
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { logger } from 'firebase-functions';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

initializeApp();
const db = getFirestore();

const TYPE_LABEL = { patient: '환자·보호자', research: '연구' };

// 하루에 나갈 수 있는 알림 메일 수.
//
// 문의 1건에 알림 1통이 나가고 제한이 없었다. 누군가 폼을 반복해서 넣으면
// (App Check 강제 여부와 무관하게) 하루 300통인 Brevo 한도가 소진되고,
// 그 뒤에는 진짜 문의가 와도 알림이 오지 않는다.
// 진짜 문의가 하루 20건을 넘는 일은 없으므로 넉넉히 30으로 둔다.
// 한도에 닿으면 그날은 "알림을 멈췄습니다" 한 통만 더 보내고 멈춘다.
const DAILY_MAIL_CAP = 30;

function seoulDay(d = new Date()) {
  // YYYY-MM-DD (Asia/Seoul)
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(d);
}

/**
 * 오늘 몫을 하나 쓴다.
 * 반환: 'ok' 보내도 됨 / 'last' 마지막 한 통(멈춤 안내) / 'over' 보내지 않음
 */
async function takeDailyQuota() {
  const ref = db.doc('config/mailQuota');
  const today = seoulDay();
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? snap.data() : {};
      const count = prev.day === today ? (prev.count || 0) : 0;
      const next = count + 1;
      tx.set(ref, { day: today, count: next, updatedAt: FieldValue.serverTimestamp() });
      if (next < DAILY_MAIL_CAP) return 'ok';
      if (next === DAILY_MAIL_CAP) return 'last';
      return 'over';
    });
  } catch (e) {
    // 세지 못했다고 알림을 끊지는 않는다. 알림이 안 오는 쪽이 더 위험하다.
    logger.error('메일 한도를 세지 못했습니다 — 이번 건은 보냅니다', e);
    return 'ok';
  }
}

export const notifyNewSubmission = onDocumentCreated(
  { document: 'submissions/{id}', region: 'asia-northeast3' },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const s = snap.data() || {};

    // 받는 사람 목록. 없으면 조용히 끝낸다 — 문의 저장을 방해하면 안 된다.
    let to = [];
    try {
      const cfg = await db.doc('config/notify').get();
      to = (cfg.exists && Array.isArray(cfg.get('to'))) ? cfg.get('to') : [];
    } catch (e) {
      logger.error('config/notify 를 읽지 못했습니다', e);
      return;
    }
    if (!to.length) {
      logger.warn('config/notify 에 받는 주소가 없어 알림을 보내지 않습니다');
      return;
    }

    // 오늘 몫을 쓴다. 한도를 넘었으면 메일을 넣지 않는다.
    const quota = await takeDailyQuota();
    if (quota === 'over') {
      logger.warn(`하루 알림 한도(${DAILY_MAIL_CAP}통)를 넘어 알림을 보내지 않습니다`, { id: snap.id });
      return;
    }
    if (quota === 'last') {
      await db.collection('mail').add({
        to: [to[0]],
        createdAt: FieldValue.serverTimestamp(),
        message: {
          subject: '[kalds.org] 오늘 문의 알림을 멈춥니다',
          text:
            `오늘 들어온 문의가 ${DAILY_MAIL_CAP}건을 넘어, 오늘은 더 이상 알림 메일을 보내지 않습니다.\n\n` +
            `문의 자체는 모두 정상으로 저장되고 있습니다. 관리자 페이지에서 확인해 주십시오.\n` +
            `https://kalds.org/admin\n\n` +
            `평소 문의는 하루 몇 건이므로, 이 메일이 왔다면 같은 사람이 반복해서\n` +
            `보냈거나 자동 프로그램이 두드리고 있을 수 있습니다.\n` +
            `알림은 내일 0시(한국 시각)에 다시 시작됩니다.`,
        },
      });
      logger.warn(`하루 알림 한도에 닿아 멈춤 안내를 보냈습니다`, { id: snap.id });
      return;
    }

    const kind = TYPE_LABEL[s.type] || '문의';
    const how =
      s.prefer === 'phone' ? '전화 연락 희망'
      : s.prefer === 'email' ? '이메일 답변 희망'
      : '';
    const reach = [s.email, s.phone, s.contact].filter(Boolean).join(' · ') || '(없음)';
    const body = String(s.message || '');
    const preview = body.length > 600 ? body.slice(0, 600) + ' …(생략)' : body;

    await db.collection('mail').add({
      to,
      // 사본을 기한이 지나면 지울 수 있게 시각을 남긴다 (purgeOldMail).
      createdAt: FieldValue.serverTimestamp(),
      message: {
        subject: `[kalds.org] 새 ${kind} 문의 — ${s.name || '이름 없음'}`,
        text:
          `새 문의가 들어왔습니다.\n\n` +
          `종류   : ${kind}\n` +
          `보낸이 : ${s.name || '(없음)'}\n` +
          `연락처 : ${reach}${how ? `  [${how}]` : ''}\n\n` +
          `내용\n──────────\n${preview}\n──────────\n\n` +
          `답변은 관리자 페이지에서 하실 수 있습니다.\n` +
          `https://kalds.org/admin\n\n` +
          `이 메일에 답장하셔도 문의하신 분께 전달되지 않습니다.`,
      },
    });

    logger.info(`알림을 큐에 넣었습니다 (${snap.id}, 수신 ${to.length}명)`);
  },
);

// 메일 발송 함수 (mail 컬렉션 → 실제 발송)
export * from './sendmail.js';
