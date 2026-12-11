/**
 * Shikomi.gs - 中間材（イカの塩辛）の仕込み記録
 * 設計: ~/kimfoods-zaiko-hacchu/docs/shikomi-design-v2.1.md
 *
 * 「仕込み記録」タブにだけ書く。既存のタブ（製造実績・原材料出庫・集計）には触れない。
 * 関数・定数は SK_ で始める（予定表示の版 v16 に、このファイルごと持っていけるように）。
 * 合言葉（APP_PASSPHRASE）は公開ページにも書かれるので秘密ではない。古い画面や誤った呼び出しを弾く印。
 */

const SK_SHEET = '仕込み記録';
const SK_CLIENT_VERSION = 1;            // 仕込み画面の版（製造開始の clientVer とは別）
const SK_MAX_PER_DAY = 3;               // 同じ品目・同じ日の有効な回数の上限
const SK_NEAR_DAYS = 3;                 // 前後この日数に記録があれば「別の仕込みか」を確かめる
const SK_BACK_DAYS = 7;                 // 過去何日まで記録できるか
const SK_CANCEL_DAYS = 7;               // 記録日時から何日まで取り消せるか
const SK_LOCK_MS = 20000;

// 中間材の定義（1回の出来上がり量と材料。レシピが変わったらここを直して出し直す）
const SK_ITEMS = {
  M024: {
    name: 'イカの塩辛', perBatch: 71, unit: 'kg',
    materials: [
      { id: 'M013', name: 'イカ', qty: 30, unit: 'kg' },
      { id: 'M020', name: 'イワシの魚醤', qty: 5, unit: 'L' },
      { id: 'M019', name: 'いしる（イカの魚醤）', qty: 6, unit: 'L' }
    ]
  }
};

const SK_HEADERS = ['仕込みID', '仕込み日（出来上がった日）', '品目ID', '品名', '回数', '1回の出来上がり量', '出来上がり合計',
  '単位', '1回の材料', '記録日時', '状態', '取消日時', '取消の理由', 'requestId', '別の仕込みとして確認', '端末', 'メモ'];

function SK_json_(obj) { return jsonResponse(obj); }
function SK_fail_(code, message, extra) {
  return SK_json_(Object.assign({ success: false, code: code, error: message }, extra || {}));
}

/** 合言葉と画面の版を確かめる。だめなら応答を返す（良ければ null） */
function SK_guard_(body) {
  const pass = PropertiesService.getScriptProperties().getProperty('APP_PASSPHRASE');
  if (!pass) return SK_fail_('not_ready', '合言葉が設定されていません（管理者に連絡してください）');
  if (String(body.key || '') !== pass) return SK_fail_('bad_key', '合言葉が違います。ページを再読み込みしてください');
  if (Number(body.clientVersion) !== SK_CLIENT_VERSION) return SK_fail_('old_client', '画面が古いため記録できません。ページを再読み込み（更新）してください');
  return null;
}

/** 管理者が1回だけ実行: 「仕込み記録」タブを作る（あれば見出しを確かめるだけ）。定数の単位も確かめる */
function SK_setupSheet() {
  const ss = getSpreadsheet();
  let sh = ss.getSheetByName(SK_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SK_SHEET);
    if (sh.getMaxColumns() < SK_HEADERS.length) sh.insertColumnsAfter(sh.getMaxColumns(), SK_HEADERS.length - sh.getMaxColumns());
    // 数の列（E・F・G）は書式を付けない（自動）。ほかは文字
    sh.getRange(1, 1, sh.getMaxRows(), 4).setNumberFormat('@');
    sh.getRange(1, 8, sh.getMaxRows(), SK_HEADERS.length - 7).setNumberFormat('@');
    // K 列（状態）は「有効／取消」だけ（事務所が手で直すときの書き間違いを防ぐ）
    sh.getRange(2, 11, sh.getMaxRows() - 1, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(['有効', '取消'], true).setAllowInvalid(false).build());
    sh.getRange(1, 1, 1, SK_HEADERS.length).setValues([SK_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  const head = sh.getRange(1, 1, 1, SK_HEADERS.length).getValues()[0].map(String);
  if (head.join('|') !== SK_HEADERS.join('|')) throw new Error('「' + SK_SHEET + '」の見出しが想定と違います: ' + head.join(','));
  Object.keys(SK_ITEMS).forEach(id => {
    const it = SK_ITEMS[id];
    if (!(it.perBatch > 0) || !it.unit || !it.materials.every(m => m.id && m.qty > 0 && m.unit)) throw new Error('SK_ITEMS の定義が不完全です: ' + id);
  });
  Logger.log('タブ OK: ' + SK_SHEET + '（スプレッドシート ' + ss.getId() + '）');
  return 'タブ OK';
}

function SK_sheet_() {
  const sh = getSpreadsheet().getSheetByName(SK_SHEET);
  if (!sh) return null;
  const head = sh.getRange(1, 1, 1, SK_HEADERS.length).getValues()[0].map(String);
  return head.join('|') === SK_HEADERS.join('|') ? sh : null;
}

function SK_today_() { return Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd'); }
function SK_addDays_(ymd, n) {
  const p = ymd.split('-').map(Number);
  return Utilities.formatDate(new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)), 'UTC', 'yyyy-MM-dd');
}
function SK_str_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  return v === null || v === undefined ? '' : String(v).trim();
}

/** タブの全行を読む */
function SK_rows_(sh) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, SK_HEADERS.length).getValues().map((r, i) => ({
    row: i + 2,
    id: SK_str_(r[0]), date: SK_str_(r[1]).substring(0, 10), itemId: SK_str_(r[2]), name: SK_str_(r[3]),
    count: Number(r[4]) || 0, perBatch: Number(r[5]) || 0, total: Number(r[6]) || 0, unit: SK_str_(r[7]),
    materials: SK_str_(r[8]), recordedAt: SK_str_(r[9]), state: SK_str_(r[10]), cancelledAt: SK_str_(r[11]),
    reason: SK_str_(r[12]), requestId: SK_str_(r[13]), other: SK_str_(r[14]), device: SK_str_(r[15])
  })).filter(x => x.id);
}

function SK_public_(x) {
  return { id: x.id, date: x.date, itemId: x.itemId, name: x.name, count: x.count, total: x.total, unit: x.unit,
    recordedAt: x.recordedAt, state: x.state, cancelledAt: x.cancelledAt, reason: x.reason, requestId: x.requestId, device: x.device };
}

/** 記録する */
function saveShikomi(body) {
  const bad = SK_guard_(body);
  if (bad) return bad;
  const item = Object.prototype.hasOwnProperty.call(SK_ITEMS, String(body.itemId || '')) ? SK_ITEMS[String(body.itemId)] : null;
  if (!item) return SK_fail_('bad_input', '品目が正しくありません');
  const count = Number(body.count);
  if (!(count >= 1 && count <= SK_MAX_PER_DAY && Math.floor(count) === count)) return SK_fail_('bad_input', '回数は1〜' + SK_MAX_PER_DAY + 'です');
  const date = String(body.date || '');
  const today = SK_today_();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > today || date < SK_addDays_(today, -SK_BACK_DAYS)) {
    return SK_fail_('bad_input', '日付は今日から' + SK_BACK_DAYS + '日前までです');
  }
  const requestId = String(body.requestId || '').trim();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(requestId)) return SK_fail_('bad_input', 'requestId が正しくありません');

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(SK_LOCK_MS)) return SK_fail_('busy', 'ほかの記録の保存中です。少し待ってから、もう一度押してください');
  try {
    const sh = SK_sheet_();
    if (!sh) return SK_fail_('not_ready', '「' + SK_SHEET + '」のタブがありません（管理者に連絡してください）');
    const rows = SK_rows_(sh);
    // 同じ送信（通信が切れて押し直した）なら、前の結果を返す
    const same = rows.find(x => x.requestId === requestId);
    if (same) return SK_json_({ success: true, duplicate: true, record: SK_public_(same) });

    const valid = rows.filter(x => x.itemId === body.itemId && x.state === '有効');
    const dayTotal = valid.filter(x => x.date === date).reduce((t, x) => t + x.count, 0);
    if (dayTotal + count > SK_MAX_PER_DAY) {
      return SK_fail_('over_limit', date + ' はすでに ' + dayTotal + ' 回記録されています。1日に記録できるのは ' + SK_MAX_PER_DAY + ' 回までです',
        { existing: valid.filter(x => x.date === date).map(SK_public_) });
    }
    const near = valid.filter(x => x.date >= SK_addDays_(date, -SK_NEAR_DAYS) && x.date <= SK_addDays_(date, SK_NEAR_DAYS));
    if (near.length && !body.confirmOther) {
      return SK_fail_('recent', '近い日に記録があります。同じ仕込みなら記録しないでください', { existing: near.map(SK_public_) });
    }

    // ID: その日の全行（取消を含む）の最大番号 + 1
    const prefix = 'SK-' + date.replace(/-/g, '') + '-';
    let maxSeq = 0;
    rows.forEach(x => { if (x.id.indexOf(prefix) === 0) maxSeq = Math.max(maxSeq, parseInt(x.id.substring(prefix.length), 10) || 0); });
    const id = prefix + String(maxSeq + 1).padStart(3, '0');
    const now = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
    const mat = item.materials.map(m => m.id + ':' + m.qty + ':' + m.unit).join(';');
    const device = String(body.device || '').substring(0, 30).replace(/^[=+\-@]/, "'$&");
    const row = [id, date, String(body.itemId), item.name, count, item.perBatch, item.perBatch * count, item.unit, mat, now, '有効', '', '',
      requestId, near.length ? '○' : '', device, ''];
    if (sh.getLastRow() + 1 > sh.getMaxRows()) {
      // 行が足りなくなったら足して、文字の書式と状態の選択肢も付ける
      const from = sh.getMaxRows() + 1;
      sh.insertRowsAfter(sh.getMaxRows(), 500);
      sh.getRange(from, 1, 500, 4).setNumberFormat('@');
      sh.getRange(from, 8, 500, SK_HEADERS.length - 7).setNumberFormat('@');
      sh.getRange(from, 11, 500, 1).setDataValidation(
        SpreadsheetApp.newDataValidation().requireValueInList(['有効', '取消'], true).setAllowInvalid(false).build());
    }
    sh.getRange(sh.getLastRow() + 1, 1, 1, row.length).setValues([row]);
    return SK_json_({ success: true, record: SK_public_({ id: id, date: date, itemId: body.itemId, name: item.name, count: count,
      total: item.perBatch * count, unit: item.unit, recordedAt: now, state: '有効', cancelledAt: '', reason: '', requestId: requestId, device: device }) });
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

/** 取り消す（行は消さない。2回押しても同じ結果） */
function cancelShikomi(body) {
  const bad = SK_guard_(body);
  if (bad) return bad;
  const id = String(body.id || '').trim();
  const reason = String(body.reason || '').substring(0, 50).replace(/^[=+\-@]/, "'$&");
  if (!id || !reason) return SK_fail_('bad_input', '取り消す記録と理由を選んでください');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(SK_LOCK_MS)) return SK_fail_('busy', 'ほかの記録の保存中です。少し待ってから、もう一度押してください');
  try {
    const sh = SK_sheet_();
    if (!sh) return SK_fail_('not_ready', '「' + SK_SHEET + '」のタブがありません');
    const x = SK_rows_(sh).find(r => r.id === id);
    if (!x) return SK_fail_('not_found', 'その記録が見つかりません');
    if (x.state === '取消') return SK_json_({ success: true, already: true, record: SK_public_(x) });
    if (x.state !== '有効') return SK_fail_('bad_state', 'この記録は取り消せません（状態: ' + x.state + '）。事務所に連絡してください');
    const limit = SK_addDays_(x.recordedAt.substring(0, 10), SK_CANCEL_DAYS);
    if (SK_today_() > limit) return SK_fail_('too_old', '記録から' + SK_CANCEL_DAYS + '日を過ぎたので、ここでは取り消せません。事務所に連絡してください');
    const now = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
    sh.getRange(x.row, 11, 1, 3).setValues([['取消', now, reason]]);
    x.state = '取消'; x.cancelledAt = now; x.reason = reason;
    return SK_json_({ success: true, record: SK_public_(x) });
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

/** 最近の記録（読むだけ）。requestId を指定すると、その記録があるかも返す */
function getShikomi(params) {
  const sh = SK_sheet_();
  if (!sh) return SK_fail_('not_ready', '「' + SK_SHEET + '」のタブがありません');
  const limit = Math.min(Math.max(Number(params && params.limit) || 10, 1), 50);
  const rows = SK_rows_(sh);
  const rid = String((params && params.requestId) || '');
  const found = rid ? rows.find(x => x.requestId === rid) : null;
  const recent = rows.slice().sort((a, b) => (b.recordedAt > a.recordedAt ? 1 : -1)).slice(0, limit).map(SK_public_);
  return SK_json_({ success: true, today: SK_today_(), items: Object.keys(SK_ITEMS).map(id => ({ id: id, name: SK_ITEMS[id].name, perBatch: SK_ITEMS[id].perBatch, unit: SK_ITEMS[id].unit })),
    maxPerDay: SK_MAX_PER_DAY, backDays: SK_BACK_DAYS, recent: recent, found: found ? SK_public_(found) : null });
}
