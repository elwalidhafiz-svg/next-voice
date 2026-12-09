/***** ENOUGH POINT · SMS → AI → SHEET (template v1 + fixes by Next, 2026-12-06) *****
 * Your iPhone sends each bank SMS here → the AI classifies it → a new row in Data_Entry (Status = Review).
 * Setup: see the Automation tab, steps 1 to 4.
 * Safety net: if the AI fails, the SMS is still saved (category Unknown) so nothing is lost.
 * Fixes vs template v1:
 *  - Accepts the SMS text even if the Shortcut sends a whole dictionary as "body".
 *  - Never writes the secret, phone number or other fields into the sheet: only the SMS text.
 *  - Clearer error notes when the AI answer is empty or not JSON.
 *  - One SMS can become two rows ({"rows":[...]}): purchase + Alinma round-up, transfer + fee.
 *  - Real-time SMS get the day they arrived (Alinma sometimes prints the next day).
 *  - Skips beneficiary / touch ID / quick access / "transfer is completed" messages before the AI.
 *  - Dashboard for the Next app: action 'summary' (read) and 'categorize' (one row), same secret.
 *  - Rows are Approved on arrival; Review only for: no category, transfers to people, AI unsure.
 *  - Empty AI answer: asks again up to 3 times (2026-12-10).
 *  - Skips SiFi company-card messages. Tabby works like a credit card: its «purchase confirmed» SMS is the expense
 *    (on the account Tabby · Purchases) and card payments to TABBY are transfers that pay the debt (2026-12-10).
 *  - Merchant rules (tab Merchant_Rules): a merchant you categorized once is never Unknown again.
 */
const ENTRY_SHEET = 'Data_Entry';

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const data = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const secret = PropertiesService.getScriptProperties().getProperty('SHORTCUT_SECRET');
    if (secret && String(data.secret) !== String(secret)) return reply_({ ok: false, error: 'wrong secret' });
    // Dashboard actions from the Next app (same secret). No secret set = refuse.
    if (data.action) {
      if (!secret) return reply_({ ok: false, error: 'set SHORTCUT_SECRET first' });
      if (data.action === 'summary') return reply_({ ok: true, data: finSummary_() });
      if (data.action === 'categorize') return reply_(finCategorize_(data));
      if (data.action === 'approve') return reply_(finApprove_(data));
      if (data.action === 'add_category') return reply_(finAddCategory_(data));
      return reply_({ ok: false, error: 'unknown action' });
    }
    const sms = extractSms_(data.body);
    const sender = String(data.sender || 'SMS').trim();
    if (!sms) return reply_({ ok: false, error: 'empty message' });
    if (sender !== 'Cash' && isNotMoney_(sms)) return reply_({ ok: true, skipped: 'not a money message' });
    let row;
    try {
      row = classify_(sms, sender);
    } catch (err) {
      row = { type: '', category: 'Unknown', note: 'AI failed: ' + String(err).slice(0, 150) };
    }
    if (row && row.skip) return reply_({ ok: true, skipped: 'AI: not a money movement' });
    // One SMS can hold two movements (purchase + Alinma round-up, transfer + fee)
    const list = ((row && Array.isArray(row.rows)) ? row.rows.filter(r => r && !r.skip) : [row]).map(applyRule_);
    if (!list.length) return reply_({ ok: true, skipped: 'AI: nothing to save' });
    list.forEach((r) => writeRow_(r, sms, sender)); // every row keeps the SMS text
    return reply_({ ok: true, saved: list });
  } catch (err) {
    return reply_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

// The Shortcut should send body = the message text. If it sends a dictionary
// (or a JSON string of one), take only its "body" / "content" / "text" field.
function extractSms_(body) {
  let b = body;
  for (let i = 0; i < 3; i++) {
    if (b && typeof b === 'object') {
      b = b.body || b.content || b.Content || b.text || '';
      continue;
    }
    const s = String(b || '').trim();
    if (s.charAt(0) === '{') {
      try { b = JSON.parse(s); continue; } catch (err) { return s; }
    }
    return s;
  }
  return String(b || '').trim();
}

function isNotMoney_(t) {
  const blocked = /(OTP|verification code|one[- ]time|do not share|don't share|رمز التحقق|رمز التفعيل|رمز الدخول|كلمة المرور|لا تشارك|declined|failed|insufficient|مرفوضة|مرفوض|غير كاف|رصيد غير|beneficiary|touch ID|quick access|is completed|ساي فاي|SiFi)/i;
  return !/\d/.test(t) || blocked.test(t);
}

function classify_(sms, sender) {
  const ss = SpreadsheetApp.getActive();
  const key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!key) throw new Error('Add ANTHROPIC_API_KEY in Script properties');
  const model = String(ss.getRangeByName('AI_MODEL').getValue() || 'claude-haiku-5-5').trim();
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const payload = JSON.stringify({
    model: model,
    max_tokens: 1500,
    system: buildPrompt_(ss),
    messages: [{ role: 'user', content: 'Today: ' + today + '\nSender: ' + sender + '\nSMS: ' + sms }]
  });
  // The AI sometimes answers with empty text (seen 2026-12-09, three SMS in a row).
  // Ask again up to 3 times before giving up; the error then says why it stopped.
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) Utilities.sleep(1500 * attempt);
    const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      payload: payload,
      muteHttpExceptions: true
    });
    const code = res.getResponseCode();
    if (code !== 200) {
      lastErr = 'AI ' + code + ' ' + res.getContentText().slice(0, 150);
      if (code === 429 || code >= 500) continue; // busy or temporary: try again
      throw new Error(lastErr);
    }
    const body = JSON.parse(res.getContentText());
    const text = (body.content || []).filter(p => p.type === 'text').map(p => p.text).join('\n');
    const a = text.indexOf('{'), z = text.lastIndexOf('}');
    if (a >= 0 && z > a) {
      try { return JSON.parse(text.slice(a, z + 1)); } catch (err) { lastErr = 'AI JSON broken: ' + text.slice(0, 80); continue; }
    }
    lastErr = 'AI answer has no JSON (stop: ' + body.stop_reason + '): ' + text.slice(0, 80);
  }
  throw new Error(lastErr);
}

function buildPrompt_(ss) {
  const rows = (name) => ss.getRangeByName(name).getValues().filter(r => String(r[0]).trim() !== '');
  const base = ss.getRangeByName('AI_PROMPT').getValues().map(r => r[0]).join('\n').trim();
  const types = rows('TYPE_TABLE').map(r => '• ' + r[0] + ' (' + r[1] + '): ' + r[2]).join('\n');
  const accounts = rows('ACCOUNT_TABLE').map(r => '• ' + r[0] + ' [' + r[1] + ', ' + r[2] + ']' + (r[3] ? ' | SMS hints: ' + r[3] : '')).join('\n');
  const cats = rows('CATEGORY_TABLE').map(r => '• ' + r[0] + ' (' + r[1] + '): ' + r[2] + (r[3] ? ' | NOT here: ' + r[3] : '')).join('\n');
  const sources = rows('SOURCE_TABLE').map(r => '• ' + r[0] + (r[5] ? ' | SMS hints: ' + r[5] : '')).join('\n');
  const currency = String(ss.getRangeByName('CURRENCY').getValue() || 'SAR');
  return base.split('{{TYPES}}').join(types).split('{{ACCOUNTS}}').join(accounts)
    .split('{{CATEGORIES}}').join(cats).split('{{INCOME_SOURCES}}').join(sources).split('{{CURRENCY}}').join(currency);
}

function writeRow_(r, sms, sender) {
  const sh = SpreadsheetApp.getActive().getSheetByName(ENTRY_SHEET);
  const colA = sh.getRange(1, 1, sh.getMaxRows(), 1).getValues();
  let last = colA.length;
  while (last > 1 && colA[last - 1][0] === '') last--;
  const row = last + 1;
  if (row > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 200);
  let date = /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') ? new Date(r.date + 'T12:00:00') : new Date();
  // SMS arrive in real time. Some banks (e.g. Alinma after late evening) print the next
  // business day. If the SMS date is within 2 days of today, use today (the day it arrived).
  if (sender !== 'Manual' && Math.abs(date - new Date()) <= 2 * 86400000) date = new Date();
  sh.getRange(row, 1).setValue(date);
  sh.getRange(row, 3, 1, 7).setValues([[r.type || '', r.category || '', r.income_source || '', r.counterparty || '',
    r.account || '', r.to_account || '', Number(r.amount) || 0]]);
  sh.getRange(row, 11, 1, 5).setValues([['', sender === 'Cash' ? 'Cash' : 'SMS', needsReview_(r, sms) ? 'Review' : 'Approved', r.note || '', sms]]);
}

// A row waits for review only when it needs a human eye (El-Walid's rule, 2026-12-06):
// no category, a transfer to a person, or the AI said it is unsure. Everything else is Approved on arrival.
function needsReview_(r, sms) {
  const type = String(r.type || ''), cat = String(r.category || ''), note = String(r.note || '');
  if (!type || cat === 'Unknown' || /AI failed/i.test(note)) return true;
  if (/· rule$/.test(note)) return false; // a merchant rule he saved himself
  if (r.unsure === true || /unsure|not sure|uncertain|unclear|not identified|unidentified|unknown|check (the|what)|estimate|purpose\?|غير متأكد|غير واضح|تقدير/i.test(note)) return true;
  if (/^(Lending Out|Lending Back|Loan In)$/.test(type)) return true;
  // money sent to a person: an outgoing transfer SMS that is not between his own accounts
  if (type !== 'Transfer' && type !== 'To Engine' && type !== 'From Engine' && cat !== 'Others' && /(حوالة صادرة|Debit Transfer|Outgoing .*Transfer)/i.test(String(sms || ''))) return true;
  return false;
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Run once from the editor to test the AI (no row is written)
function testClassify() {
  const sms = 'شراء عبر نقاط بيع\nبطاقة 5057* مدى;أثير\nمن Cafe AlQah*\nمبلغ 11 SAR\nفي 26-12-06 22:58\nإيداع 1.65 SAR فى حساب الادخار';
  Logger.log(JSON.stringify(classify_(sms, 'alinma'), null, 2));
}

// Reads the rows whose note says «AI failed», asks the AI again and only LOGS the answers (writes nothing).
function testFailedRows() {
  const sh = SpreadsheetApp.getActive().getSheetByName(ENTRY_SHEET);
  const v = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 15).getValues();
  v.forEach((r, i) => {
    if (!/AI failed/i.test(String(r[13]))) return;
    let out;
    try { out = JSON.stringify(classify_(String(r[14]), 'SMS')); } catch (err) { out = 'ERR ' + err; }
    Logger.log('row ' + (i + 2) + ' → ' + out);
  });
}

// Logs how the two Tabby messages are classified (writes nothing).
function testTabby() {
  ['Your SAR 285.09 purchase at Noon is confirmed. Track your upcoming payments with the Tabby app: https://s.tabby.sa/jsTbaH',
   'شراء إنترنت 72.09 SAR \nبطاقة مدى 5057*\nحساب **8000\nمن TABBY\nفي 2026-12-09 10:16\nمع ادخار 10.81 SAR في حساب *8001',
   'ساي فاي: تمت إضافة 800.00 SAR إلى ميزانية الاشتراكات .'].forEach((sms) => {
    let out;
    try { out = isNotMoney_(sms) ? 'SKIPPED before AI' : JSON.stringify(classify_(sms, 'SMS')); } catch (err) { out = 'ERR ' + err; }
    Logger.log(out);
  });
}

// Run once to test the full path (writes one row to Data_Entry)
function testSaveCash() {
  const note = 'Cash expense: 30 SAR — juice and bread';
  const r = classify_(note, 'Cash');
  writeRow_(r, note, 'Cash');
  Logger.log('Saved: ' + JSON.stringify(r));
}

/***** DASHBOARD FOR THE NEXT APP *****/
const RULES_SHEET = 'Merchant_Rules';
const tz_ = () => Session.getScriptTimeZone();
const norm_ = (x) => String(x || '').trim().toLowerCase().replace(/\s+/g, ' ');

function rules_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(RULES_SHEET);
  const map = {};
  if (!sh || sh.getLastRow() < 2) return map;
  sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues().forEach(r => { if (norm_(r[0])) map[norm_(r[0])] = { type: String(r[1] || ''), category: String(r[2] || '') }; });
  return map;
}

// A merchant with a saved rule gets its type / category when the AI left it Unknown
function applyRule_(r) {
  try {
    if (!r || (r.category !== 'Unknown' && r.type)) return r;
    const rule = rules_()[norm_(r.counterparty)];
    if (!rule) return r;
    if (rule.type) r.type = rule.type;
    r.category = rule.type === 'Expense' || rule.type === 'Refund' || !rule.type ? rule.category : '';
    r.note = ((r.note || '') + ' · rule').trim();
  } catch (err) { /* rules are optional */ }
  return r;
}

function saveRule_(counterparty, type, category) {
  const key = norm_(counterparty);
  if (!key) return;
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(RULES_SHEET);
  if (!sh) {
    sh = ss.insertSheet(RULES_SHEET, ss.getNumSheets());
    sh.getRange(1, 1, 1, 4).setValues([['Counterparty (as in SMS)', 'Type', 'Category', 'Saved on']]).setFontWeight('bold');
  }
  const n = sh.getLastRow();
  const keys = n > 1 ? sh.getRange(2, 1, n - 1, 1).getValues().map(r => norm_(r[0])) : [];
  const i = keys.indexOf(key);
  const row = i === -1 ? n + 1 : i + 2;
  sh.getRange(row, 1, 1, 4).setValues([[String(counterparty).trim(), type, category, new Date()]]);
}

function finSummary_() {
  const ss = SpreadsheetApp.getActive();
  const now = new Date();
  const ym = Utilities.formatDate(now, tz_(), 'yyyy-MM');
  const day = Number(Utilities.formatDate(now, tz_(), 'd'));
  const year = Number(ym.slice(0, 4)), month = Number(ym.slice(5));
  const daysInMonth = new Date(year, month, 0).getDate();
  const cats = ss.getRangeByName('CATEGORY_TABLE').getValues().filter(r => String(r[0]).trim()).map(r => ({ name: String(r[0]), cls: String(r[1]) }));
  // Plan: Forecast row of this month (row 5 = headers, Jan = row 6)
  const fc = ss.getSheetByName('Forecast');
  const head = fc.getRange(5, 1, 1, fc.getLastColumn()).getValues()[0].map(String);
  const reportYear = Number(ss.getRangeByName('REPORT_YEAR').getValue());
  const planRow = reportYear === year ? fc.getRange(5 + month, 1, 1, head.length).getValues()[0] : [];
  const plan = {};
  cats.forEach(c => { const i = head.indexOf(c.name, 8); plan[c.name] = i === -1 ? 0 : Number(planRow[i]) || 0; });
  // Actuals: Data_Entry rows of this month
  const sh = ss.getSheetByName(ENTRY_SHEET);
  const n = sh.getLastRow();
  const rows = n > 1 ? sh.getRange(2, 1, n - 1, 15).getValues() : [];
  const spent = {}; cats.forEach(c => { spent[c.name] = 0; });
  let income = 0, toEngine = 0, loan = 0, review = 0, lastEntry = '';
  const tx = [];
  rows.forEach((r, i) => {
    if (!(r[0] instanceof Date)) return;
    const d = Utilities.formatDate(r[0], tz_(), 'yyyy-MM-dd');
    if (d > lastEntry) lastEntry = d;
    const type = String(r[2]), cat = String(r[3]), amt = Number(r[8]) || 0;
    if (String(r[12]) === 'Review') review++;
    const status = String(r[12]);
    if (d.slice(0, 7) === ym || status === 'Review' || cat === 'Unknown' || !type) tx.push({ row: i + 2, date: d, type: type, category: cat, counterparty: String(r[5]), account: String(r[6]), to_account: String(r[7]), amount: amt, status: status, note: String(r[13]).slice(0, 200), sms: String(r[14]).slice(0, 300) });
    if (d.slice(0, 7) !== ym) return;
    if (type === 'Income') income += amt;
    else if (type === 'Expense' || type === 'Refund') { if (!(cat in spent)) spent[cat] = 0; spent[cat] -= amt; }
    else if (type === 'To Engine') toEngine -= amt;
    else if (type === 'From Engine') toEngine -= amt;
    else if (type === 'Loan Payment') loan -= amt;
  });
  const acc = ss.getRangeByName('ACCOUNT_TABLE').getValues().filter(r => String(r[0]).trim()).map(r => ({ name: String(r[0]), role: String(r[2]), balance: Number(r[7]) || 0 }));
  const ep = ss.getSheetByName('Enough Point');
  return {
    month: ym, day: day, daysInMonth: daysInMonth, currency: String(ss.getRangeByName('CURRENCY').getValue() || 'SAR'),
    incomePlan: Number(planRow[1]) || 0, income: income, loanPlan: Number(planRow[6]) || 0, loan: loan, toEngine: toEngine,
    categories: cats.map(c => ({ name: c.name, cls: c.cls, plan: plan[c.name] || 0, spent: Math.round((spent[c.name] || 0) * 100) / 100 })),
    tx: tx.slice(-400), review: review, lastEntry: lastEntry, accounts: acc,
    shieldTarget: Number(ep.getRange('C32').getValue()) || 0, savingsTarget: Number(ss.getSheetByName('Settings').getRange('B7').getValue()) || 0,
    types: ss.getRangeByName('TYPE_TABLE').getValues().map(r => String(r[0])).filter(x => x && x !== 'Type'),
    generated: Utilities.formatDate(now, tz_(), "yyyy-MM-dd HH:mm")
  };
}

// Sets type / category of ONE row, only if the row still matches what the app showed
function finCategorize_(d) {
  const sh = SpreadsheetApp.getActive().getSheetByName(ENTRY_SHEET);
  const row = Number(d.row);
  if (!(row >= 2 && row <= sh.getLastRow())) return { ok: false, error: 'bad row' };
  const cur = sh.getRange(row, 1, 1, 15).getValues()[0];
  if (Math.abs((Number(cur[8]) || 0) - (Number(d.amount) || 0)) > 0.005 || norm_(cur[5]) !== norm_(d.counterparty)) return { ok: false, error: 'row changed — refresh' };
  const type = String(d.type || 'Expense');
  const types = SpreadsheetApp.getActive().getRangeByName('TYPE_TABLE').getValues().map(r => String(r[0]));
  if (types.indexOf(type) === -1) return { ok: false, error: 'unknown type' };
  const isSpend = type === 'Expense' || type === 'Refund';
  const cat = isSpend ? String(d.category || '') : '';
  if (isSpend) {
    const cats = SpreadsheetApp.getActive().getRangeByName('CATEGORY_TABLE').getValues().map(r => String(r[0]));
    if (!cat || cat === 'Unknown' || cats.indexOf(cat) === -1) return { ok: false, error: 'unknown category' };
  }
  sh.getRange(row, 3, 1, 2).setValues([[type, cat]]);
  if (d.to_account !== undefined && !isSpend) sh.getRange(row, 8).setValue(String(d.to_account || ''));
  sh.getRange(row, 13).setValue('Approved');
  if (d.remember && cur[5]) saveRule_(cur[5], type, cat);
  return { ok: true, row: row, type: type, category: cat };
}

// Marks ONE reviewed row Approved, only if it still matches what the app showed
function finApprove_(d) {
  const sh = SpreadsheetApp.getActive().getSheetByName(ENTRY_SHEET);
  const row = Number(d.row);
  if (!(row >= 2 && row <= sh.getLastRow())) return { ok: false, error: 'bad row' };
  const cur = sh.getRange(row, 1, 1, 15).getValues()[0];
  if (Math.abs((Number(cur[8]) || 0) - (Number(d.amount) || 0)) > 0.005 || norm_(cur[5]) !== norm_(d.counterparty)) return { ok: false, error: 'row changed — refresh' };
  if (!String(cur[2]) || String(cur[3]) === 'Unknown') return { ok: false, error: 'set its category first' };
  sh.getRange(row, 13).setValue('Approved');
  return { ok: true, row: row };
}

// Adds ONE spending category in the first empty row of Settings → CATEGORIES (all tabs read it from there),
// and optionally its plan for the current month in Forecast. Never touches existing rows.
function finAddCategory_(d) {
  const ss = SpreadsheetApp.getActive();
  const name = String(d.name || '').trim().slice(0, 40);
  const cls = ['Need', 'Want', 'Growth'].indexOf(String(d.cls)) === -1 ? 'Want' : String(d.cls);
  if (!name || /[|{}]/.test(name)) return { ok: false, error: 'bad name' };
  const rng = ss.getRangeByName('CATEGORY_TABLE');
  const vals = rng.getValues();
  if (vals.some(r => norm_(r[0]) === norm_(name))) return { ok: false, error: 'category exists' };
  let i = -1;
  for (let k = 1; k < vals.length; k++) if (!String(vals[k][0]).trim()) { i = k; break; }
  if (i === -1) return { ok: false, error: 'category table is full' };
  rng.getSheet().getRange(rng.getRow() + i, rng.getColumn(), 1, 3).setValues([[name, cls, 'Added from the Next app']]);
  SpreadsheetApp.flush();
  const plan = Number(d.plan) || 0;
  if (plan > 0) {
    const fc = ss.getSheetByName('Forecast');
    const head = fc.getRange(5, 1, 1, fc.getLastColumn()).getValues()[0].map(String);
    const col = head.indexOf(name, 8);
    const now = new Date();
    if (col !== -1 && Number(ss.getRangeByName('REPORT_YEAR').getValue()) === now.getFullYear()) fc.getRange(5 + Number(Utilities.formatDate(now, tz_(), 'M')), col + 1).setValue(plan);
  }
  return { ok: true, name: name, cls: cls };
}

// Run once from the editor to test the dashboard read
function testSummary() { Logger.log(JSON.stringify(finSummary_(), null, 1).slice(0, 3000)); }
