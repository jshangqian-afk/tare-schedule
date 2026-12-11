/**
 * Code.gs - WebApp エントリーポイントと各種API
 *
 * フロントエンドからの呼び出しを doGet/doPost で受け、action パラメータで分岐。
 *
 * エンドポイント:
 *   GET  ?action=getMaster                       原材料マスター取得
 *   GET  ?action=getHistory&year=2026&month=05   月次集計取得
 *   POST { action: 'saveMaster', ... }           原材料マスター保存
 *   POST { action: 'saveProduction', ... }       製造実績保存 + 原材料自動出庫
 *   GET  ?action=getShikomi / POST saveShikomi・cancelShikomi   仕込み記録（Shikomi.gs）
 */

function doGet(e) {
  try {
    const action = (e && e.parameter && e.parameter.action) || '';
    switch (action) {
      case 'getMaster':  return getMaster();
      case 'getHistory': return getHistory(e.parameter);
      case 'getShikomi': return getShikomi(e.parameter);   // 仕込み記録（Shikomi.gs）
      default:           return errorResponse('Unknown action: ' + action);
    }
  } catch (err) {
    return errorResponse(err.message || err);
  }
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    switch (body.action) {
      case 'saveMaster':     return saveMaster(body);
      case 'saveProduction': return saveProduction(body);
      case 'saveShikomi':    return saveShikomi(body);     // 仕込み記録（Shikomi.gs）
      case 'cancelShikomi':  return cancelShikomi(body);
      default:               return errorResponse('Unknown action: ' + body.action);
    }
  } catch (err) {
    return errorResponse(err.message || err);
  }
}

// ============================================================
// 原材料マスター
// ============================================================

// 原材料マスターの列定義。
// F〜G(単価 / 単価の単位)は原価計算のために後から追加した列。
// 既存データの列位置を動かさないよう、最終更新日の後ろに足している。
const MASTER_HEADERS = [
  'タレ種類', '原材料名', '1バッチ使用量', '単位', '最終更新日',
  '単価(税抜)', '単価の単位'
];

/**
 * 原材料マスターに原価計算用の列が無ければ追加し、ヘッダーを設定する。
 * 既存データはそのまま。列数(読み書きに使う幅)を返す。
 */
function ensureMasterColumns(sheet) {
  const need = MASTER_HEADERS.length;
  const max = sheet.getMaxColumns();
  if (max < need) {
    sheet.insertColumnsAfter(max, need - max);
  }
  const headers = sheet.getRange(1, 6, 1, 2).getValues()[0];
  const expected = MASTER_HEADERS.slice(5);
  if (expected.some((h, i) => String(headers[i]) !== h)) {
    sheet.getRange(1, 6, 1, 2).setValues([expected]).setFontWeight('bold');
  }
  // 一時的に「入荷量 / 入荷単位 / 入荷金額」の3列構成だった名残(H列)を掃除する
  if (max >= 8 && String(sheet.getRange(1, 8).getValue()) === '入荷金額(税抜)') {
    sheet.getRange(1, 8).clearContent();
  }
  return need;
}

/**
 * 全タレ種類の原材料マスターを取得。
 * レスポンス: { success: true, data: { A: [...], B: [...], C: [...] } }
 */
function getMaster() {
  const sheet = getSheet('原材料マスター');
  const width = ensureMasterColumns(sheet);
  const lastRow = sheet.getLastRow();
  const data = { A: [], B: [], C: [] };

  if (lastRow < 2) return successResponse({ data: data });

  const rows = sheet.getRange(2, 1, lastRow - 1, width).getValues();
  rows.forEach(row => {
    const [tareType, name, amount, unit] = row;
    if (!tareType || !data[tareType]) return;
    if (!name) return;
    data[tareType].push({
      name: String(name),
      amount: Number(amount) || 0,
      unit: String(unit || ''),
      unitPrice: Number(row[5]) || 0,
      priceUnit: String(row[6] || '')
    });
  });

  // マスターに重複行があっても1件に正規化して返す(防御策)
  Object.keys(data).forEach(k => { data[k] = dedupeByName(data[k]); });

  return successResponse({ data: data });
}

/**
 * 指定タレ種類の原材料マスターを全置換。
 * body: { action, tareType: 'A',
 *         ingredients: [{ name, amount, unit, unitPrice, priceUnit }, ...] }
 */
function saveMaster(body) {
  const tareType = body.tareType;
  const ingredients = body.ingredients || [];

  if (!['A', 'B', 'C'].includes(tareType)) {
    return errorResponse('tareType は A/B/C のいずれかを指定してください: ' + tareType);
  }

  const sheet = getSheet('原材料マスター');
  const width = ensureMasterColumns(sheet);
  const lastRow = sheet.getLastRow();
  const now = new Date();
  const timestamp = formatTimestamp(now);

  // 該当タレ種類の既存行を削除(下から削除すると行番号がずれない)
  if (lastRow >= 2) {
    const values = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = values.length - 1; i >= 0; i--) {
      if (values[i][0] === tareType) {
        sheet.deleteRow(i + 2);
      }
    }
  }

  // 新しい行を末尾に追加
  if (ingredients.length > 0) {
    const newRows = ingredients.map(ing => [
      tareType,
      String(ing.name || ''),
      Number(ing.amount) || 0,
      String(ing.unit || ''),
      timestamp,
      Number(ing.unitPrice) || 0,
      String(ing.priceUnit || '')
    ]);
    sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, width).setValues(newRows);
  }

  return successResponse({ tareType: tareType, count: ingredients.length });
}

// ============================================================
// 製造実績
// ============================================================

/**
 * 製造実績を保存し、原材料を自動出庫、月次・年次集計を更新する。
 * body: { action, pattern: '①' | '②', startTime: 'HH:MM', tareTypes: ['A'] | ['A','B'] }
 */
function saveProduction(body) {
  const pattern = body.pattern;
  const startTime = body.startTime;
  const tareTypes = body.tareTypes || [];

  if (!['①', '②'].includes(pattern)) {
    return errorResponse('pattern は ① または ② を指定してください: ' + pattern);
  }
  if (!startTime || !/^\d{2}:\d{2}$/.test(startTime)) {
    return errorResponse('startTime は HH:MM 形式で指定してください: ' + startTime);
  }
  if (pattern === '①' && tareTypes.length < 1) {
    return errorResponse('パターン①では tareTypes に1要素が必要です');
  }
  if (pattern === '②' && tareTypes.length < 2) {
    return errorResponse('パターン②では tareTypes に2要素が必要です');
  }

  // 同じ日の記録の確認と書き込みを1人ずつにする(ほぼ同時の二度押しで両方入らないように)
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return errorResponse('ほかの記録の保存中です。少し待ってから、もう一度押してください。');
  }
  try {
    return saveProductionLocked_(body, pattern, startTime, tareTypes);
  } finally {
    // 書き込みをシートに反映してからロックを外す(次の人が古い内容を読まないように)
    SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

// 1日に炊ける上限(物理的に2回まで。2026-12-01 本人確認)。名前は v16 と重ならないようにしている
const HF_MAX_BATCHES_ = 2;

/**
 * 製造実績のうち、指定日の行を { row, id, pattern, round, tareType, startTime, recordedAt } で返す。
 * row はシートの行番号。
 */
function readDayRecords_(productionDate) {
  const sheet = getSheet('製造実績');
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
  const out = [];
  values.forEach((r, i) => {
    if (normDate_(r[0]) !== productionDate) return;
    out.push({
      row: i + 2,
      id: String(r[1]).trim(),
      pattern: String(r[2]),
      round: Number(r[3]) || 0,
      tareType: String(r[4]),
      startTime: hfTime_(r[5]),
      recordedAt: hfStamp_(r[7])
    });
  });
  return out;
}

/** 時刻のセル(本番では時刻型のことがある)を 'HH:mm' にする */
function hfTime_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TIMEZONE, 'HH:mm');
  const m = String(v || '').match(/(\d{1,2}):(\d{2})/);
  return m ? ('0' + m[1]).slice(-2) + ':' + m[2] : String(v || '');
}

/** 記録日時のセルを 'yyyy-MM-dd HH:mm:ss' の文字にする */
function hfStamp_(v) {
  return v instanceof Date ? formatTimestamp(v) : String(v || '');
}

/** 日付のセルを 'yyyy-MM-dd' の文字にする(日付でなければそのまま) */
function hfDate_(v) {
  return v instanceof Date ? normDate_(v) : (v === null || v === undefined ? '' : v);
}

/** すでにある記録があるときの返事(画面はこれを見て、確認を出し直す) */
function dayConflictResponse_(code, message, records, productionDate) {
  return jsonResponse({
    success: false,
    code: code,
    error: message,
    productionDate: productionDate,
    limit: HF_MAX_BATCHES_,
    existing: records.map(r => ({
      id: r.id, pattern: r.pattern, round: r.round, tareType: r.tareType,
      startTime: r.startTime, recordedAt: r.recordedAt
    }))
  });
}

// 取消のシートの列は v16(予定表示の版)の決まりに合わせる(docs/spec v16・gas/Init.gs)
//  取消済み記録: A〜K=製造実績の A〜K、L〜Q=予定の列(Q は「取消 日時 理由」)、R=削除日時、S=削除のきっかけ
//  取消済み出庫: A〜G=原材料出庫の A〜G、H=削除日時、I=削除のきっかけ、J=元の H、K=元の I
const HF_ARCH_PROD_HEADERS_ = ['製造日', '製造ID', 'パターン', '回数', 'タレ種類', 'スタート時刻', 'タレ取り出し予定時刻', '記録日時',
  '遡及記録', '遅延日数', '備考', '予定タレ', '予定との差', '変更理由', '現場メモ', '予定の回', '取消', '削除日時', '削除のきっかけ'];
const HF_ARCH_DISP_HEADERS_ = ['製造日', '製造ID', 'タレ種類', '原材料名', '出庫量', '単位', '記録日時', '削除日時', '削除のきっかけ',
  '使用マスターバージョン（元の H）', '遡及記録（元の I）'];
const HF_CANCEL_WHY_ = '押し直し';

/** 取消のシートを用意する(無ければ v16 と同じ見出しで作り、全部の列を文字の書式にする) */
function hfArchSheet_(name, headers) {
  const ss = getSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    if (sheet.getMaxColumns() < headers.length) sheet.insertColumnsAfter(sheet.getMaxColumns(), headers.length - sheet.getMaxColumns());
    sheet.getRange(1, 1, sheet.getMaxRows(), headers.length).setNumberFormat('@');
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  return sheet;
}

/** シートの行のうち、製造ID(B列)が ids に入る行の番号(2〜)を返す */
function hfFindRows_(values, idSet) {
  const hit = [];
  values.forEach((r, i) => { if (idSet[String(r[1]).trim()]) hit.push(i); });
  return hit;
}

/** 行番号(0始まり・昇順)を、続いている塊ごとに下から消す */
function hfDeleteRows_(sheet, idxs) {
  for (let k = idxs.length - 1; k >= 0;) {
    let j = k;
    while (j > 0 && idxs[j - 1] === idxs[j] - 1) j--;
    sheet.deleteRows(idxs[j] + 2, k - j + 1);
    k = j - 1;
  }
}

/** 集計から、取り消した製造の分を引く(作り直さない。手で入れた行や横の列には触れない) */
function hfSubtractAggregate_(sheetName, keyOf, batches) {
  const sheet = getSheet(sheetName);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  const data = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
  const touched = {};
  batches.forEach(b => {
    const key = keyOf(b.date);
    data.forEach((row, i) => {
      if (String(row[0]) !== key || String(row[1]) !== b.tareType) return;
      row[2] = Math.max(0, (Number(row[2]) || 0) - 1);
      const amt = b.amounts[String(row[3])];
      if (amt) row[4] = Math.round(((Number(row[4]) || 0) - amt) * 1e6) / 1e6; // 小数の誤差を残さない
      touched[i] = true;
    });
  });
  Object.keys(touched).forEach(k => {
    const i = Number(k);
    sheet.getRange(i + 2, 3).setValue(data[i][2]);
    sheet.getRange(i + 2, 5).setValue(data[i][4]);
  });
}

/**
 * 押し直しで取り消す記録を、製造実績・原材料出庫から「取消済み記録」「取消済み出庫」へ移し、集計から引く。
 * 控えを先に書いてから消す(途中で止まっても記録が消えたままにならない)。
 */
function cancelRecords_(ids, timestamp) {
  const idSet = {};
  ids.forEach(id => { idSet[id] = true; });

  // 製造実績(A〜K を写す)
  const prod = getSheet('製造実績');
  const pLast = prod.getLastRow();
  const pVals = pLast >= 2 ? prod.getRange(2, 1, pLast - 1, Math.min(11, prod.getMaxColumns())).getValues() : [];
  const pHit = hfFindRows_(pVals, idSet);
  const batches = pHit.map(i => ({ id: String(pVals[i][1]).trim(), date: normDate_(pVals[i][0]), tareType: String(pVals[i][4]), amounts: {} }));

  // 原材料出庫(A〜I を写す)
  const disp = getSheet('原材料出庫');
  const dLast = disp.getLastRow();
  const dVals = dLast >= 2 ? disp.getRange(2, 1, dLast - 1, Math.min(9, disp.getMaxColumns())).getValues() : [];
  const dHit = hfFindRows_(dVals, idSet);
  dHit.forEach(i => {
    const b = batches.find(x => x.id === String(dVals[i][1]).trim());
    if (b) b.amounts[String(dVals[i][3])] = (b.amounts[String(dVals[i][3])] || 0) + (Number(dVals[i][4]) || 0);
  });

  if (pHit.length) {
    const arch = hfArchSheet_('取消済み記録', HF_ARCH_PROD_HEADERS_);
    const rows = pHit.map(i => {
      const v = pVals[i];
      const base = [hfDate_(v[0]), v[1], v[2], v[3], v[4], hfTime_(v[5]), hfTime_(v[6]), hfStamp_(v[7]),
        v[8] === undefined ? '' : v[8], v[9] === undefined ? '' : v[9], v[10] === undefined ? '' : v[10]];
      return base.map(x => String(x)).concat(['', '', '', '', '', '取消 ' + timestamp + ' ' + HF_CANCEL_WHY_, timestamp, HF_CANCEL_WHY_]);
    });
    arch.getRange(arch.getLastRow() + 1, 1, rows.length, HF_ARCH_PROD_HEADERS_.length).setValues(rows);
  }
  if (dHit.length) {
    const arch = hfArchSheet_('取消済み出庫', HF_ARCH_DISP_HEADERS_);
    const rows = dHit.map(i => {
      const v = dVals[i];
      return [hfDate_(v[0]), v[1], v[2], v[3], v[4], v[5], hfStamp_(v[6]), timestamp, HF_CANCEL_WHY_,
        v[7] === undefined ? '' : v[7], v[8] === undefined ? '' : v[8]].map(x => String(x));
    });
    arch.getRange(arch.getLastRow() + 1, 1, rows.length, HF_ARCH_DISP_HEADERS_.length).setValues(rows);
  }

  hfDeleteRows_(disp, dHit);
  hfDeleteRows_(prod, pHit);
  hfSubtractAggregate_('月次集計', d => d.substring(0, 7), batches);
  hfSubtractAggregate_('年次集計', d => d.substring(0, 4), batches);
}

/** 取消済み記録にある製造IDの連番も数に入れる(同じIDを使い回さない。v16 と同じく B 列) */
function maxCancelledSeq_(datePrefix) {
  const bin = getSpreadsheet().getSheetByName('取消済み記録');
  if (!bin || bin.getLastRow() < 2) return 0;
  let maxSeq = 0;
  bin.getRange(2, 2, bin.getLastRow() - 1, 1).getValues().forEach(r => {
    const id = String(r[0] || '');
    if (id.startsWith(datePrefix + '-')) {
      const seq = parseInt(id.substring(9), 10);
      if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
    }
  });
  return maxSeq;
}

function saveProductionLocked_(body, pattern, startTime, tareTypes) {
  const now = new Date();
  const timestamp = formatTimestamp(now);

  // 製造日: body.productionDate('yyyy-MM-dd') があればその日付を、無ければ当日を使う。
  // 過去日付の記録に対応。製造ID・月次/年次集計のキーもこの日付に揃える。
  // 一方 timestamp(記録日時) は実際に記録した現在時刻のまま残す。
  const prodDateObj = parseProductionDate(body.productionDate, now);
  const productionDate = formatDate(prodDateObj);
  const newBatches = pattern === '②' ? 2 : 1;

  // --- 同じ日の記録の確認(2026-12-11 二重記録の防止) ---
  let dayRecords = readDayRecords_(productionDate);
  const replaceIds = Array.isArray(body.replaceIds) ? body.replaceIds.map(x => String(x).trim()).filter(Boolean) : [];
  if (replaceIds.length) {
    const known = {};
    dayRecords.forEach(r => { known[r.id] = true; });
    const unknown = replaceIds.filter(id => !known[id]);
    if (unknown.length) {
      return dayConflictResponse_('stale', '取り消そうとした記録は、すでに取り消されています(' + unknown.join(', ') + ')。今の記録を確かめてください。', dayRecords, productionDate);
    }
  }
  const remaining = dayRecords.filter(r => replaceIds.indexOf(r.id) < 0);
  // 古い画面(この確認を知らない)からの記録は、同じ日に記録があれば止めて、再読み込みしてもらう
  if (remaining.length && !body.clientVer) {
    return errorResponse('画面が古いため記録できません。ページを再読み込み(更新)してから、もう一度押してください。');
  }
  if (remaining.length + newBatches > HF_MAX_BATCHES_) {
    return dayConflictResponse_('over_limit',
      productionDate + ' はすでに ' + remaining.length + ' 回分の記録があります。1日に記録できるのは ' + HF_MAX_BATCHES_ + ' 回までです。',
      remaining, productionDate);
  }
  if (remaining.length && !body.confirmSecond) {
    return dayConflictResponse_('exists',
      productionDate + ' はすでに記録があります。2回目の製造か、押し直しかを選んでください。',
      remaining, productionDate);
  }

  // 全マスターを一度取得(出庫処理で使う)
  const masterAll = readMasterMap();

  // バッチごとの情報を組み立てる
  const batches = [];
  batches.push({
    round: 1,
    tareType: tareTypes[0],
    startTime: startTime,
    pickupTime: addMinutesToTime(startTime, PHASES.PICKUP)
  });
  if (pattern === '②') {
    const batch2Start = addMinutesToTime(startTime, BATCH2_START_OFFSET);
    batches.push({
      round: 2,
      tareType: tareTypes[1],
      startTime: batch2Start,
      pickupTime: addMinutesToTime(batch2Start, PHASES.PICKUP)
    });
  }

  // 製造ID採番(各バッチごと)。
  // 基準連番を一度だけ取得し、バッチ順に +1 ずつ振る。
  // (以前は各バッチで都度最大連番を読んでいたため、未書き込みの状態では
  //  複数バッチに同じIDが振られていた。連番方式で重複を防ぐ)
  const productionIds = [];
  const idInfo = peekMaxProductionSeq(prodDateObj);
  idInfo.maxSeq = Math.max(idInfo.maxSeq, maxCancelledSeq_(idInfo.prefix));
  batches.forEach((b, i) => {
    b.productionId = idInfo.prefix + '-' + String(idInfo.maxSeq + i + 1).padStart(3, '0');
    productionIds.push(b.productionId);
  });

  // 製造実績シートに追記
  const productionSheet = getSheet('製造実績');
  const productionRows = batches.map(b => [
    productionDate,
    b.productionId,
    pattern,
    b.round,
    b.tareType,
    b.startTime,
    b.pickupTime,
    timestamp
  ]);
  productionSheet.getRange(productionSheet.getLastRow() + 1, 1, productionRows.length, 8)
    .setValues(productionRows);

  // 原材料出庫 + 集計更新
  const dispatchSheet = getSheet('原材料出庫');
  batches.forEach(b => {
    const ingredients = masterAll[b.tareType] || [];
    if (ingredients.length === 0) return;

    const dispatchRows = ingredients.map(ing => [
      productionDate,
      b.productionId,
      b.tareType,
      ing.name,
      ing.amount,
      ing.unit,
      timestamp
    ]);
    dispatchSheet.getRange(dispatchSheet.getLastRow() + 1, 1, dispatchRows.length, 7)
      .setValues(dispatchRows);

    updateAggregate('月次集計', formatYearMonth(prodDateObj), b.tareType, ingredients);
    updateAggregate('年次集計', formatYear(prodDateObj), b.tareType, ingredients);
  });

  // 押し直し: 新しい記録を書いてから前の記録を取り消す(途中で止まっても記録が消えたままにならない)
  if (replaceIds.length) cancelRecords_(replaceIds, timestamp);

  return successResponse({ productionIds: productionIds });
}

/**
 * マスターを { A: [...], B: [...], C: [...] } の形で読み込む。
 */
function readMasterMap() {
  const sheet = getSheet('原材料マスター');
  const lastRow = sheet.getLastRow();
  const result = { A: [], B: [], C: [] };
  if (lastRow < 2) return result;

  const rows = sheet.getRange(2, 1, lastRow - 1, 4).getValues();
  rows.forEach(row => {
    const [tareType, name, amount, unit] = row;
    if (!result[tareType] || !name) return;
    result[tareType].push({
      name: String(name),
      amount: Number(amount) || 0,
      unit: String(unit || '')
    });
  });

  // マスターに重複行があっても出庫が2倍にならないよう、名前で重複排除(防御策)
  Object.keys(result).forEach(k => { result[k] = dedupeByName(result[k]); });
  return result;
}

// ============================================================
// 集計(月次・年次共通)
// ============================================================

/**
 * 集計シートを更新する。
 * keyValue: 年月(YYYY-MM)または年(YYYY)
 * シート構造: [キー, タレ種類, 製造回数, 原材料名, 合計使用量, 単位]
 */
function updateAggregate(sheetName, keyValue, tareType, ingredients) {
  const sheet = getSheet(sheetName);
  // 期間キー("2026-06"等)が日付に自動変換されないよう、A列をテキスト書式に固定
  sheet.getRange('A:A').setNumberFormat('@');
  const lastRow = sheet.getLastRow();
  const data = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, 6).getValues() : [];

  // 既存行を (原材料名 → シート行番号) で索引化、同時に既存 製造回数 を読む
  const ingredientRowMap = {};
  let existingCount = 0;
  data.forEach((row, i) => {
    if (String(row[0]) === String(keyValue) && row[1] === tareType) {
      ingredientRowMap[String(row[3])] = i + 2; // シート上の行番号(1-based、ヘッダー除く)
      existingCount = Number(row[2]) || 0;
    }
  });

  const newCount = existingCount + 1;

  // 各原材料を加算 or 新規追加
  ingredients.forEach(ing => {
    const rowNum = ingredientRowMap[ing.name];
    if (rowNum) {
      const oldAmount = Number(sheet.getRange(rowNum, 5).getValue()) || 0;
      sheet.getRange(rowNum, 3).setValue(newCount);
      sheet.getRange(rowNum, 5).setValue(oldAmount + (Number(ing.amount) || 0));
    } else {
      sheet.appendRow([keyValue, tareType, newCount, ing.name, Number(ing.amount) || 0, ing.unit]);
    }
  });

  // 既存行の製造回数を新カウントに統一(マスター変更で消えた原材料の行も整合させる)
  Object.values(ingredientRowMap).forEach(rowNum => {
    sheet.getRange(rowNum, 3).setValue(newCount);
  });
}

// ============================================================
// 履歴取得(将来用)
// ============================================================

/**
 * 月次集計を取得。
 * params: { year: '2026', month: '05' }
 */
function getHistory(params) {
  const year = params && params.year;
  const month = params && params.month;
  const sheet = getSheet('月次集計');
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return successResponse({ data: [] });

  const rows = sheet.getRange(2, 1, lastRow - 1, 6).getValues();

  // 期間キーが Date 型に化けていても 'yyyy-MM'/'yyyy' に正規化して比較する
  const keyOf = v => {
    if (v instanceof Date) return Utilities.formatDate(v, TIMEZONE, 'yyyy-MM');
    return String(v);
  };

  let filtered = rows;
  if (year && month) {
    const yearMonth = year + '-' + String(month).padStart(2, '0');
    filtered = rows.filter(r => keyOf(r[0]) === yearMonth);
  } else if (year) {
    filtered = rows.filter(r => keyOf(r[0]).startsWith(year));
  }

  const data = filtered.map(r => ({
    yearMonth:    keyOf(r[0]),
    tareType:     r[1],
    count:        Number(r[2]) || 0,
    ingredient:   String(r[3]),
    totalAmount:  Number(r[4]) || 0,
    unit:         String(r[5] || '')
  }));

  return successResponse({ data: data });
}
