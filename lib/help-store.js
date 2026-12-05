/* ============================================================
   明路 · 求助卡服务端领域逻辑（lib/help-store.js）

   这是演示实现：内存 Map 存储，进程重启即清空。
   生产环境应替换为带 TTL 的持久化存储（Redis / 数据库），
   并继续遵守“只存令牌哈希、不存明文”的约束。

   本模块不接 server.js 路由；只提供纯领域方法。
   安全口径：
   - ownerToken / helperToken 只在这里生成一次，Map 中只存 SHA-256；
   - 返回给调用方的视图绝不包含令牌哈希或另一方的令牌；
   - 联系人视图不包含主人决定、回复或其他字段答案；
   - 所有状态由服务端根据回复/决定/时间派生，不信任入参 status。
   ============================================================ */
'use strict';

const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 5 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ITEMS = 100;
const MAX_OPTIONS = 12;
const MAX_CARDS = 500;
const MAX_TEXT = 500;

const ANSWER_TYPES = {
  text: 1,
  number: 1,
  date: 1,
  singleChoice: 1,
  multiChoice: 1,
  yesNo: 1
};

const STATUS = {
  PENDING: 'pending',
  PARTIAL: 'partial',
  ANSWERED: 'answered',
  RESOLVED: 'resolved',
  CLOSED: 'closed',
  EXPIRED: 'expired'
};

const OWNER_DECISIONS = {
  PENDING: 'pending',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  SUPERSEDED: 'superseded'
};

const ALLOWED_DECISIONS = {
  accepted: 1,
  rejected: 1,
  superseded: 1
};

const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];

const cards = new Map(); // cardId -> card
const ownerIndex = new Map(); // token hash hex -> cardId
const helperIndex = new Map(); // token hash hex -> cardId

class HelpStoreError extends Error {
  constructor(code, message, status) {
    super(message || code);
    this.name = 'HelpStoreError';
    this.code = code;
    this.status = status || 400;
  }
}

function fail(code, message, status) {
  throw new HelpStoreError(code, message, status);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return false; }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clipCodePoints(text, max) {
  const s = String(text == null ? '' : text);
  let out = '';
  let count = 0;
  for (let i = 0; i < s.length && count < max; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
      out += s.substr(i, 2);
      i++;
    } else {
      out += s.charAt(i);
    }
    count++;
  }
  return out;
}

function cleanText(value, max) {
  const s = String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clipCodePoints(s, max);
}

function hasDataUrl(value) {
  const s = String(value == null ? '' : value);
  return /\bdata:[a-z0-9.+-]+\//i.test(s) || /;\s*base64\s*,/i.test(s);
}

function rejectDataUrl(value, name, code) {
  if (hasDataUrl(value)) {
    fail(code || 'INVALID_PAYLOAD', (name || '内容') + ' 不能包含 data URL 或内嵌文件。', 400);
  }
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') { return null; }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest();
}

function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function randomCardId() {
  return 'hc-' + crypto.randomBytes(9).toString('base64url');
}

function ttlFrom(options) {
  let ttl = options && Number.isFinite(options.ttlMs)
    ? options.ttlMs
    : Number(process.env.MINGLU_HELP_TTL_MS);
  if (!Number.isFinite(ttl) || ttl <= 0) { ttl = DEFAULT_TTL_MS; }
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.floor(ttl)));
}

function timeFrom(options) {
  return options && Number.isFinite(options.now) ? options.now : Date.now();
}

function tokenCard(token, index, hashField) {
  if (typeof token !== 'string' || !token) { return null; }
  const digest = hashToken(token);
  const cardId = index.get(digest.toString('hex'));
  if (!cardId) { return null; }
  const card = cards.get(cardId);
  if (!card) { return null; }
  const expected = card[hashField];
  if (!expected || expected.length !== digest.length) { return null; }
  return crypto.timingSafeEqual(expected, digest) ? card : null;
}

function normalizeOptions(raw) {
  if (!Array.isArray(raw)) { return []; }
  if (raw.length > MAX_OPTIONS) {
    fail('INVALID_PAYLOAD', '选项数量超过上限。');
  }
  const seen = new Set();
  const out = [];
  raw.slice(0, MAX_OPTIONS).forEach(function (opt) {
    if (!isPlainObject(opt)) { fail('INVALID_PAYLOAD', 'options 里的每一项必须是对象。'); }
    const optionId = cleanText(opt.optionId, 20);
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(optionId)) {
      fail('INVALID_PAYLOAD', 'optionId 不合法。');
    }
    if (RESERVED_KEYS.indexOf(optionId) >= 0) {
      fail('INVALID_PAYLOAD', 'optionId 不能使用原型污染键。');
    }
    if (seen.has(optionId)) { fail('INVALID_PAYLOAD', 'optionId 不能重复。'); }
    seen.add(optionId);
    const label = cleanText(opt.label, 40) || optionId;
    rejectDataUrl(label, '选项文字');
    out.push({ optionId: optionId, label: label });
  });
  return out;
}

function normalizeItem(raw, index) {
  if (!isPlainObject(raw)) { fail('INVALID_PAYLOAD', 'items 里第 ' + (index + 1) + ' 项不是对象。'); }

  const itemId = cleanText(raw.itemId, 64);
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(itemId)) {
    fail('INVALID_PAYLOAD', 'itemId 不合法。');
  }
  if (RESERVED_KEYS.indexOf(itemId) >= 0) {
    fail('INVALID_PAYLOAD', 'itemId 不能使用原型污染键。');
  }

  const label = cleanText(raw.label, 60);
  if (!label) { fail('INVALID_PAYLOAD', '字段名称不能为空。'); }
  rejectDataUrl(label, '字段名称');

  const answerType = cleanText(raw.answerType, 20);
  if (!ANSWER_TYPES[answerType]) { fail('INVALID_PAYLOAD', 'answerType 不合法。'); }

  const question = cleanText(raw.question, 300) || ('「' + label + '」这一项需要填写什么？');
  const requirement = cleanText(raw.requirement, 300);
  const risk = cleanText(raw.risk, 300);
  rejectDataUrl(question, '问题');
  rejectDataUrl(requirement, '原表要求');
  rejectDataUrl(risk, '风险提示');

  const fieldFingerprint = cleanText(raw.fieldFingerprint, 32);
  if (!/^[0-9a-f]{16}$/.test(fieldFingerprint)) {
    fail('INVALID_PAYLOAD', 'fieldFingerprint 必须是 16 位十六进制。');
  }

  let options = [];
  if (answerType === 'singleChoice' || answerType === 'multiChoice' || answerType === 'yesNo') {
    options = normalizeOptions(raw.options);
    if (!options.length) { fail('INVALID_PAYLOAD', '选择类字段必须有选项。'); }
    if (answerType === 'multiChoice' && options.length > MAX_OPTIONS) {
      fail('INVALID_PAYLOAD', '选项过多。');
    }
    if (answerType === 'yesNo' && options.length !== 2) {
      fail('INVALID_PAYLOAD', 'yesNo 必须恰好有两个选项。');
    }
  }

  const constraints = isPlainObject(raw.constraints) ? raw.constraints : {};
  let min = toNumberOrNull(raw.min != null ? raw.min : constraints.min);
  let max = toNumberOrNull(raw.max != null ? raw.max : constraints.max);
  let step = toNumberOrNull(raw.step != null ? raw.step : constraints.step);
  if (answerType !== 'number') {
    min = null;
    max = null;
    step = null;
  } else {
    if (min !== null && max !== null && min > max) {
      fail('INVALID_PAYLOAD', 'min 不能大于 max。');
    }
    if (step !== null && step <= 0) {
      fail('INVALID_PAYLOAD', 'step 必须大于 0。');
    }
  }

  return {
    itemId: itemId,
    label: label,
    required: !!raw.required,
    question: question,
    requirement: requirement,
    risk: risk,
    answerType: answerType,
    options: options,
    fieldFingerprint: fieldFingerprint,
    min: min,
    max: max,
    step: step,
    reply: null,
    ownerDecision: OWNER_DECISIONS.PENDING,
    decisionAt: null,
    reconfirmRequested: false
  };
}

function getPublicStatus(card, now) {
  if (!card) { return STATUS.PENDING; }
  if (card.closedAt) { return STATUS.CLOSED; }
  const at = Number.isFinite(now) ? now : Date.now();
  if (at >= card.expiresAt) { return STATUS.EXPIRED; }

  const items = Array.isArray(card.items) ? card.items : [];
  if (items.length && items.every(function (item) {
    return item.ownerDecision === OWNER_DECISIONS.ACCEPTED ||
      item.ownerDecision === OWNER_DECISIONS.SUPERSEDED;
  })) {
    return STATUS.RESOLVED;
  }
  if (items.length && items.every(function (item) { return !!item.reply; })) {
    return STATUS.ANSWERED;
  }
  if (items.some(function (item) {
    return !!item.reply || item.ownerDecision !== OWNER_DECISIONS.PENDING;
  })) {
    return STATUS.PARTIAL;
  }
  return STATUS.PENDING;
}

function refreshStatus(card, now) {
  card.status = getPublicStatus(card, now);
  return card.status;
}

function requireOwner(ownerToken, now) {
  const card = tokenCard(ownerToken, ownerIndex, 'ownerTokenHash');
  if (!card) { fail('CARD_NOT_FOUND', '这张求助卡不存在。', 404); }
  refreshStatus(card, now);
  return card;
}

function requireHelper(helperToken, now) {
  const card = tokenCard(helperToken, helperIndex, 'helperTokenHash');
  if (!card) { fail('CARD_NOT_FOUND', '这张求助卡不存在。', 404); }
  refreshStatus(card, now);
  return card;
}

function copyOption(option) {
  return { optionId: option.optionId, label: option.label };
}

function copyReply(reply) {
  if (!reply) { return null; }
  return {
    value: Array.isArray(reply.value) ? reply.value.slice() : reply.value,
    displayValue: reply.displayValue,
    sourceLabel: reply.sourceLabel,
    repliedAt: reply.repliedAt,
    revision: reply.revision
  };
}

function helperItemView(item) {
  return {
    itemId: item.itemId,
    label: item.label,
    required: item.required,
    question: item.question,
    requirement: item.requirement,
    risk: item.risk,
    answerType: item.answerType,
    options: item.options.map(copyOption),
    fieldFingerprint: item.fieldFingerprint,
    // 联系人更新时需要带版本号；这里只给版本与是否答过，不给回复正文
    replyRevision: item.reply ? item.reply.revision : 0,
    hasReply: !!item.reply,
    needsReconfirm: !!item.reconfirmRequested
  };
}

function ownerItemView(item) {
  return {
    itemId: item.itemId,
    label: item.label,
    required: item.required,
    question: item.question,
    requirement: item.requirement,
    risk: item.risk,
    answerType: item.answerType,
    options: item.options.map(copyOption),
    fieldFingerprint: item.fieldFingerprint,
    reply: copyReply(item.reply),
    ownerDecision: item.ownerDecision,
    decisionAt: item.decisionAt,
    reconfirmRequested: !!item.reconfirmRequested
  };
}

function helperView(card) {
  return {
    cardId: card.cardId,
    formTitleSafe: card.formTitleSafe,
    status: card.status,
    createdAt: card.createdAt,
    expiresAt: card.expiresAt,
    revision: card.revision,
    itemCount: card.items.length,
    items: card.items.map(helperItemView)
  };
}

function terminalView(card) {
  return {
    cardId: card.cardId,
    formTitleSafe: card.formTitleSafe,
    status: card.status,
    createdAt: card.createdAt,
    expiresAt: card.expiresAt,
    closedAt: card.closedAt,
    revision: card.revision
  };
}

function ownerView(card) {
  if (card.status === STATUS.CLOSED || card.status === STATUS.EXPIRED) {
    return terminalView(card);
  }
  return {
    cardId: card.cardId,
    formTitleSafe: card.formTitleSafe,
    status: card.status,
    createdAt: card.createdAt,
    expiresAt: card.expiresAt,
    closedAt: card.closedAt,
    revision: card.revision,
    itemCount: card.items.length,
    items: card.items.map(ownerItemView)
  };
}

function normalizeSourceLabel(sourceLabel) {
  let label = cleanText(sourceLabel, 40).replace(/[<>]/g, '');
  if (!label) { label = '家人'; }
  rejectDataUrl(label, '联系人来源称呼', 'INVALID_SOURCE');
  if (/系统|官方|明路|管理员|客服|平台|助手/.test(label)) {
    fail('INVALID_SOURCE', '联系人来源称呼不能伪装成系统或官方。', 400);
  }
  return label;
}

function optionById(item, optionId) {
  for (let i = 0; i < item.options.length; i++) {
    if (item.options[i].optionId === optionId) { return item.options[i]; }
  }
  return null;
}

function normalizeAnswer(item, answer) {
  if (item.answerType === 'singleChoice' || item.answerType === 'yesNo') {
    let optionId = null;
    if (typeof answer === 'string') { optionId = answer; }
    else if (isPlainObject(answer) && typeof answer.optionId === 'string') { optionId = answer.optionId; }
    if (!optionId) { fail('INVALID_ANSWER', '这一项需要选择一个选项。'); }
    const option = optionById(item, optionId);
    if (!option) { fail('INVALID_OPTION', '这个选项不在原表里。'); }
    return { value: option.optionId, displayValue: option.label };
  }

  if (item.answerType === 'multiChoice') {
    let values = null;
    if (Array.isArray(answer)) { values = answer; }
    else if (isPlainObject(answer) && Array.isArray(answer.optionIds)) { values = answer.optionIds; }
    if (!values || !values.length) { fail('INVALID_ANSWER', '这一项至少选择一个选项。'); }
    if (values.length > item.options.length) { fail('INVALID_ANSWER', '选项数量超出范围。'); }
    const seen = new Set();
    const labels = [];
    const picked = [];
    for (let i = 0; i < values.length; i++) {
      const id = values[i];
      if (typeof id !== 'string' || !id) { fail('INVALID_OPTION', '选项格式不正确。'); }
      if (seen.has(id)) { fail('INVALID_ANSWER', '同一个选项不能重复提交。'); }
      seen.add(id);
      const option = optionById(item, id);
      if (!option) { fail('INVALID_OPTION', '这个选项不在原表里。'); }
      picked.push(option.optionId);
      labels.push(option.label);
    }
    return { value: picked, displayValue: labels.join('、') };
  }

  if (item.answerType === 'number') {
    let text = null;
    if (typeof answer === 'number' && Number.isFinite(answer)) { text = String(answer); }
    else if (typeof answer === 'string') { text = answer.trim(); }
    if (!text || !/^-?(?:\d+|\d*\.\d+)$/.test(text)) {
      fail('INVALID_ANSWER', '这一项必须填写数字。');
    }
    const value = Number(text);
    if (!Number.isFinite(value)) { fail('INVALID_ANSWER', '这一项必须填写有限数字。'); }
    if (item.min !== null && value < item.min) { fail('INVALID_ANSWER', '数字不能小于允许范围。'); }
    if (item.max !== null && value > item.max) { fail('INVALID_ANSWER', '数字不能大于允许范围。'); }
    if (item.step !== null) {
      const base = item.min !== null ? item.min : 0;
      const steps = (value - base) / item.step;
      if (Math.abs(steps - Math.round(steps)) > 1e-9) {
        fail('INVALID_ANSWER', '数字不符合原表允许的步长。');
      }
    }
    return { value: text, displayValue: text };
  }

  if (item.answerType === 'date') {
    const text = typeof answer === 'string' ? answer.trim() : '';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!m) { fail('INVALID_ANSWER', '日期必须是 YYYY-MM-DD。'); }
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day) {
      fail('INVALID_ANSWER', '这个日期不存在。');
    }
    return { value: text, displayValue: text };
  }

  const text = typeof answer === 'string' ? cleanText(answer, MAX_TEXT) : '';
  if (!text) { fail('INVALID_ANSWER', '这一项还没有填写内容。'); }
  rejectDataUrl(text, '回答', 'INVALID_ANSWER');
  return { value: text, displayValue: text };
}

function createCard(safePayload, options) {
  if (!isPlainObject(safePayload)) { fail('INVALID_PAYLOAD', '创建求助卡需要对象。'); }
  const rawItems = Array.isArray(safePayload.items) ? safePayload.items : [];
  if (!rawItems.length) { fail('INVALID_PAYLOAD', '至少需要一个待问项。'); }
  if (rawItems.length > MAX_ITEMS) { fail('INVALID_PAYLOAD', '一次最多 ' + MAX_ITEMS + ' 项。'); }
  if (cards.size >= MAX_CARDS) { fail('STORE_FULL', '演示环境求助卡已满，请稍后再试。', 507); }

  const items = rawItems.map(normalizeItem);
  const seenItems = new Set();
  items.forEach(function (item) {
    if (seenItems.has(item.itemId)) { fail('INVALID_PAYLOAD', 'itemId 不能重复。'); }
    seenItems.add(item.itemId);
  });

  const now = timeFrom(options);
  const ttl = ttlFrom(options);

  let ownerToken;
  let helperToken;
  let ownerHash;
  let helperHash;
  do {
    ownerToken = randomToken();
    helperToken = randomToken();
    ownerHash = hashToken(ownerToken);
    helperHash = hashToken(helperToken);
  } while (ownerToken === helperToken || ownerHash.equals(helperHash));

  let cardId = randomCardId();
  while (cards.has(cardId)) { cardId = randomCardId(); }

  const formTitleSafe = cleanText(safePayload.formTitleSafe || safePayload.formTitle, 80) || '一张表';
  rejectDataUrl(formTitleSafe, '表单标题');

  const card = {
    cardId: cardId,
    ownerTokenHash: ownerHash,
    helperTokenHash: helperHash,
    formTitleSafe: formTitleSafe,
    items: items,
    createdAt: now,
    expiresAt: now + ttl,
    closedAt: null,
    revision: 1,
    status: STATUS.PENDING
  };
  card.status = getPublicStatus(card, now);

  cards.set(cardId, card);
  ownerIndex.set(ownerHash.toString('hex'), cardId);
  helperIndex.set(helperHash.toString('hex'), cardId);

  // 明文 token 只在这里返回一次
  return {
    cardId: card.cardId,
    ownerToken: ownerToken,
    helperToken: helperToken,
    formTitleSafe: card.formTitleSafe,
    status: card.status,
    expiresAt: card.expiresAt,
    revision: card.revision,
    itemCount: card.items.length
  };
}

function getForHelper(helperToken, options) {
  const now = timeFrom(options);
  const card = requireHelper(helperToken, now);
  if (card.status === STATUS.CLOSED) { fail('CARD_CLOSED', '这张求助卡已经关闭。', 410); }
  if (card.status === STATUS.EXPIRED) { fail('CARD_EXPIRED', '这张求助卡已经过期。', 410); }
  return helperView(card);
}

function getForOwner(ownerToken, options) {
  const card = requireOwner(ownerToken, timeFrom(options));
  return ownerView(card);
}

function submitReply(helperToken, itemId, answer, sourceLabel, expectedRevision, options) {
  const now = timeFrom(options);
  const card = requireHelper(helperToken, now);
  if (card.status === STATUS.CLOSED) { fail('CARD_CLOSED', '这张求助卡已经关闭。', 410); }
  if (card.status === STATUS.EXPIRED) { fail('CARD_EXPIRED', '这张求助卡已经过期。', 410); }
  if (card.status === STATUS.RESOLVED) { fail('CARD_RESOLVED', '这张求助卡已经处理完。', 409); }

  const item = card.items.find(function (x) { return x.itemId === String(itemId || ''); });
  if (!item) { fail('ITEM_NOT_FOUND', '没有这一项。', 404); }
  if (item.ownerDecision !== OWNER_DECISIONS.PENDING) {
    fail('DECISION_LOCKED', '本人已经处理过这一项，不能再改。', 409);
  }

  if (!Number.isInteger(expectedRevision)) {
    fail('INVALID_REVISION', '必须带上当前的回复版本。');
  }
  const currentRevision = item.reply ? item.reply.revision : 0;
  if (expectedRevision !== currentRevision) {
    const err = new HelpStoreError('REVISION_CONFLICT', '回复已经在别处更新，请重新读取。', 409);
    err.currentRevision = currentRevision;
    throw err;
  }

  const normalized = normalizeAnswer(item, answer);
  const source = normalizeSourceLabel(sourceLabel);

  item.reply = {
    value: normalized.value,
    displayValue: normalized.displayValue,
    sourceLabel: source,
    repliedAt: now,
    revision: currentRevision + 1
  };
  item.reconfirmRequested = false;
  card.revision += 1;
  refreshStatus(card, now);

  return {
    cardId: card.cardId,
    itemId: item.itemId,
    reply: copyReply(item.reply),
    status: card.status,
    revision: card.revision
  };
}

function decide(ownerToken, itemId, decision, expectedReplyRevision, options) {
  const now = timeFrom(options);
  const card = requireOwner(ownerToken, now);
  if (card.status === STATUS.CLOSED) { fail('CARD_CLOSED', '这张求助卡已经关闭。', 410); }
  if (card.status === STATUS.EXPIRED) { fail('CARD_EXPIRED', '这张求助卡已经过期。', 410); }

  const choice = String(decision || '');
  if (!ALLOWED_DECISIONS[choice]) { fail('INVALID_DECISION', '决定只能是 accepted、rejected 或 superseded。'); }

  const item = card.items.find(function (x) { return x.itemId === String(itemId || ''); });
  if (!item) { fail('ITEM_NOT_FOUND', '没有这一项。', 404); }
  if (!item.reply) { fail('NO_REPLY', '这一项还没有回复，不能确认。', 409); }

  if (!Number.isInteger(expectedReplyRevision)) {
    fail('INVALID_REVISION', '必须带上当前的回复版本。');
  }
  if (expectedReplyRevision !== item.reply.revision) {
    const err = new HelpStoreError('REVISION_CONFLICT', '回复已经更新，请重新回读。', 409);
    err.currentRevision = item.reply.revision;
    throw err;
  }

  if (item.ownerDecision === choice) {
    // 重复提交相同决定：幂等，不改 revision，也不重复写 decisionAt
    return ownerView(card);
  }
  if (item.ownerDecision === OWNER_DECISIONS.ACCEPTED && choice !== OWNER_DECISIONS.ACCEPTED) {
    fail('DECISION_LOCKED', '已经确认采用的回答不能再改。', 409);
  }

  item.ownerDecision = choice;
  item.decisionAt = now;
  card.revision += 1;
  refreshStatus(card, now);
  return ownerView(card);
}

function reaskItem(ownerToken, itemId, expectedReplyRevision, options) {
  const now = timeFrom(options);
  const card = requireOwner(ownerToken, now);
  if (card.status === STATUS.CLOSED) { fail('CARD_CLOSED', '这张求助卡已经关闭。', 410); }
  if (card.status === STATUS.EXPIRED) { fail('CARD_EXPIRED', '这张求助卡已经过期。', 410); }

  const item = card.items.find(function (x) { return x.itemId === String(itemId || ''); });
  if (!item) { fail('ITEM_NOT_FOUND', '没有这一项。', 404); }
  if (item.ownerDecision === OWNER_DECISIONS.ACCEPTED) {
    fail('DECISION_LOCKED', '已经确认采用的回答，请先撤销再重新询问。', 409);
  }
  if (!Number.isInteger(expectedReplyRevision)) {
    fail('INVALID_REVISION', '必须带上当前的回复版本。');
  }
  const currentRevision = item.reply ? item.reply.revision : 0;
  if (expectedReplyRevision !== currentRevision) {
    const err = new HelpStoreError('REVISION_CONFLICT', '回复已经更新，请重新读取。', 409);
    err.currentRevision = currentRevision;
    throw err;
  }

  item.reply = null;
  item.ownerDecision = OWNER_DECISIONS.PENDING;
  item.decisionAt = null;
  item.reconfirmRequested = true;
  card.revision += 1;
  refreshStatus(card, now);
  return ownerView(card);
}

function undoDecision(ownerToken, itemId, expectedReplyRevision, options) {
  const now = timeFrom(options);
  const card = requireOwner(ownerToken, now);
  if (card.status === STATUS.CLOSED) { fail('CARD_CLOSED', '这张求助卡已经关闭。', 410); }
  if (card.status === STATUS.EXPIRED) { fail('CARD_EXPIRED', '这张求助卡已经过期。', 410); }

  const item = card.items.find(function (x) { return x.itemId === String(itemId || ''); });
  if (!item) { fail('ITEM_NOT_FOUND', '没有这一项。', 404); }
  if (!item.reply) { fail('NO_REPLY', '这一项还没有回复，不能撤销。', 409); }
  if (item.ownerDecision !== OWNER_DECISIONS.ACCEPTED) {
    fail('NOT_ACCEPTED', '只有已经确认采用的回答才能撤销。', 409);
  }
  if (!Number.isInteger(expectedReplyRevision)) {
    fail('INVALID_REVISION', '必须带上当前的回复版本。');
  }
  if (expectedReplyRevision !== item.reply.revision) {
    const err = new HelpStoreError('REVISION_CONFLICT', '回复已经更新，请重新读取。', 409);
    err.currentRevision = item.reply.revision;
    throw err;
  }

  item.ownerDecision = OWNER_DECISIONS.PENDING;
  item.decisionAt = null;
  item.reconfirmRequested = false;
  card.revision += 1;
  refreshStatus(card, now);
  return ownerView(card);
}

function rotateHelperToken(ownerToken, options) {
  const now = timeFrom(options);
  const card = requireOwner(ownerToken, now);
  if (card.status === STATUS.CLOSED) { fail('CARD_CLOSED', '这张求助卡已经关闭。', 410); }
  if (card.status === STATUS.EXPIRED) { fail('CARD_EXPIRED', '这张求助卡已经过期。', 410); }

  let helperToken;
  let helperHash;
  do {
    helperToken = randomToken();
    helperHash = hashToken(helperToken);
  } while (helperHash.equals(card.ownerTokenHash) || helperHash.equals(card.helperTokenHash));

  helperIndex.delete(card.helperTokenHash.toString('hex'));
  card.helperTokenHash = helperHash;
  helperIndex.set(helperHash.toString('hex'), card.cardId);

  return {
    cardId: card.cardId,
    helperToken: helperToken,
    expiresAt: card.expiresAt,
    revision: card.revision
  };
}

function closeCard(ownerToken, options) {
  const now = timeFrom(options);
  const card = requireOwner(ownerToken, now);
  if (card.closedAt) { return ownerView(card); }

  card.closedAt = now;
  card.status = STATUS.CLOSED;
  card.revision += 1;
  return ownerView(card);
}

function expireCards(now) {
  const at = Number.isFinite(now) ? now : Date.now();
  let changed = 0;
  for (const card of cards.values()) {
    if (card.closedAt) { continue; }
    if (at >= card.expiresAt && card.status !== STATUS.EXPIRED) {
      card.status = STATUS.EXPIRED;
      changed += 1;
    }
  }
  return changed;
}

function resetStore() {
  cards.clear();
  ownerIndex.clear();
  helperIndex.clear();
}

function countCards() {
  return cards.size;
}

// 演示用清理：只标记过期，不删除，便于 owner 读取最小终态。
const cleanupTimer = setInterval(function () {
  try { expireCards(Date.now()); } catch (e) { /* 演示实现：清理失败不影响请求 */ }
}, 60 * 1000);
if (cleanupTimer && typeof cleanupTimer.unref === 'function') { cleanupTimer.unref(); }

module.exports = {
  HelpStoreError: HelpStoreError,
  STATUS: STATUS,
  ANSWER_TYPES: ANSWER_TYPES,
  OWNER_DECISIONS: OWNER_DECISIONS,
  DEFAULT_TTL_MS: DEFAULT_TTL_MS,
  MIN_TTL_MS: MIN_TTL_MS,
  MAX_TTL_MS: MAX_TTL_MS,

  createCard: createCard,
  getForHelper: getForHelper,
  submitReply: submitReply,
  getForOwner: getForOwner,
  decide: decide,
  reaskItem: reaskItem,
  undoDecision: undoDecision,
  rotateHelperToken: rotateHelperToken,
  closeCard: closeCard,
  expireCards: expireCards,
  getPublicStatus: getPublicStatus,

  // 测试/演示辅助
  resetStore: resetStore,
  countCards: countCards
};