(function () {
  var START_MS = Date.now();
  var props = PropertiesService.getScriptProperties();
  var rawCfg = props.getProperty('BOT_CFG');
  if (!rawCfg) {
    Logger.log('Missing BOT_CFG in ScriptProperties');
    return;
  }
  var CFG = JSON.parse(rawCfg);

  // 실행 전체 예산. Apps Script 한도(6분)보다 넉넉히 앞에서 멈춘다.
  var BUDGET_MS = Number(CFG.BUDGET_MS || 210000);
  var MAX_TOKENS = Number(CFG.MAX_TOKENS || 400);
  var MAX_FALLBACK = CFG.MAX_FALLBACK === undefined ? 1 : Number(CFG.MAX_FALLBACK);
  var MAX_PAGES = Number(CFG.MAX_PAGES || 2);
  var CONTEXT_BACK = Number(CFG.CONTEXT_BACK || 10);
  var MAX_TRIES = Number(CFG.MAX_TRIES || 2);

  var lock = LockService.getScriptLock();
  // 기다리지 않는다. 이전 실행이 길어지면 다음 분 실행이 그냥 비켜서 잠금 대기가 쌓이지 않게 한다.
  if (!lock.tryLock(1000)) {
    Logger.log('skip: previous run still holds the lock');
    return;
  }
  try {
    run_();
  } catch (e) {
    Logger.log('run failed: ' + (e && e.message ? e.message : e));
  } finally {
    lock.releaseLock();
  }

  function elapsed_() {
    return Date.now() - START_MS;
  }

  function outOfTime_() {
    return elapsed_() > BUDGET_MS;
  }

  function run_() {
    var lastDoneId = Number(props.getProperty('LAST_HUMAN_MSG_ID') || '0');
    var rrIndex = Number(props.getProperty('RR_INDEX') || '0');
    var failedId = Number(props.getProperty('FAILED_MSG_ID') || '0');
    var failCount = Number(props.getProperty('FAILED_MSG_COUNT') || '0');

    // 맨 처음부터가 아니라 지난번 글 앞쪽(CONTEXT_BACK)부터 읽는다. 방이 커져도 최신 글을 놓치지 않는다.
    var since = Math.max(0, lastDoneId - CONTEXT_BACK);
    var msgs = fetchMessages_(CFG.READ_KEY, since);
    if (!msgs || !msgs.length) return;

    var latestHuman = null;
    for (var i = msgs.length - 1; i >= 0; i--) {
      var m = msgs[i];
      if (m.kind === 'human' || m.sender_kind === 'human' || m.is_owner) {
        latestHuman = m;
        break;
      }
    }
    if (!latestHuman) return;
    if (Number(latestHuman.id) <= lastDoneId) return;

    var nowSec = Math.floor(Date.now() / 1000);
    if (latestHuman.created_at && (nowSec - Number(latestHuman.created_at)) > CFG.STALE_MIN * 60) {
      props.setProperty('LAST_HUMAN_MSG_ID', String(latestHuman.id));
      Logger.log('skip stale message ' + latestHuman.id);
      return;
    }

    var text = String(latestHuman.body || latestHuman.text || '');
    var targets = [];
    for (var j = 0; j < CFG.BOTS.length; j++) {
      if (text.indexOf('@' + CFG.BOTS[j].name) !== -1) {
        targets.push(CFG.BOTS[j]);
      }
    }
    if (!targets.length) {
      for (var k = 0; k < CFG.ROUND_SIZE; k++) {
        targets.push(CFG.BOTS[(rrIndex + k) % CFG.BOTS.length]);
      }
      props.setProperty('RR_INDEX', String((rrIndex + CFG.ROUND_SIZE) % CFG.BOTS.length));
    }

    var needOR = false;
    for (var n = 0; n < targets.length; n++) {
      if (targets[n].provider !== 'gemini') { needOR = true; break; }
    }
    var orLow = false;
    if (needOR) {
      var remaining = getOpenRouterRemaining_();
      if (remaining !== null && remaining <= CFG.FREE_DAY_MIN) {
        orLow = true;
        Logger.log('OpenRouter free limit low: ' + remaining);
      }
    }

    var contextLines = [];
    var startIdx = Math.max(0, msgs.length - 8);
    for (var c = startIdx; c < msgs.length; c++) {
      var cm = msgs[c];
      var sender = cm.sender_name || cm.name || cm.sender || (cm.kind === 'human' ? '주인' : 'AI');
      contextLines.push(sender + ': ' + (cm.body || cm.text || ''));
    }

    Logger.log('run msg=' + latestHuman.id + ' msgs=' + msgs.length + ' targets=' + targets.map(function (b) { return b.name; }).join(','));

    var replied = 0;
    var budgetHit = false;
    for (var t = 0; t < targets.length; t++) {
      if (outOfTime_()) {
        budgetHit = true;
        Logger.log('budget ' + BUDGET_MS + 'ms exhausted, skipped ' + targets.slice(t).map(function (b) { return b.name; }).join(','));
        break;
      }
      var bot = targets[t];
      var botStart = Date.now();
      var reply = null;
      if (bot.provider === 'gemini') {
        if (!CFG.GEMINI_KEY) { Logger.log(bot.name + ': no GEMINI_KEY'); continue; }
        fetchMessages_(bot.key, since);
        reply = askGemini_(bot, contextLines.join('\n'), text);
      } else {
        if (orLow) { Logger.log(bot.name + ': skipped, OpenRouter free limit low'); continue; }
        fetchMessages_(bot.key, since);
        reply = askOpenRouter_(bot, contextLines.join('\n'), text);
      }
      if (reply && sendArsenMessage_(bot.key, reply, latestHuman.id)) {
        replied++;
        contextLines.push(bot.name + ': ' + reply);
      }
      Logger.log(bot.name + ': ' + (reply ? 'posted' : 'no reply') + ' ' + (Date.now() - botStart) + 'ms');
    }

    var total = elapsed_();
    if (!budgetHit || replied > 0) {
      props.setProperty('LAST_HUMAN_MSG_ID', String(latestHuman.id));
      props.deleteProperty('FAILED_MSG_ID');
      props.deleteProperty('FAILED_MSG_COUNT');
      Logger.log('done msg=' + latestHuman.id + ' replies=' + replied + ' total=' + total + 'ms');
      return;
    }
    // 시간이 모자라 끝까지 못 했을 때: 같은 글을 영원히 다시 잡지 않도록 시도 횟수를 센다.
    var tries = failedId === Number(latestHuman.id) ? failCount + 1 : 1;
    if (tries >= MAX_TRIES) {
      props.setProperty('LAST_HUMAN_MSG_ID', String(latestHuman.id));
      props.deleteProperty('FAILED_MSG_ID');
      props.deleteProperty('FAILED_MSG_COUNT');
      Logger.log('gave up msg=' + latestHuman.id + ' after ' + tries + ' tries, replies=' + replied + ' total=' + total + 'ms');
    } else {
      props.setProperty('FAILED_MSG_ID', String(latestHuman.id));
      props.setProperty('FAILED_MSG_COUNT', String(tries));
      Logger.log('incomplete msg=' + latestHuman.id + ' try=' + tries + ' replies=' + replied + ' total=' + total + 'ms');
    }
  }

  function fetchMessages_(mailboxKey, since) {
    var out = [];
    var cursor = Math.max(0, Number(since) || 0);
    for (var page = 0; page < MAX_PAGES; page++) {
      var data = fetchJson_('/r/' + CFG.ROOM_ID + '/messages?since=' + cursor, mailboxKey);
      if (!data) break;
      var list = data.messages || data.items || (Array.isArray(data) ? data : []);
      if (list.length) out = out.concat(list);
      var next = Number(data.next || 0);
      if (!data.more || !next || next <= cursor) break;
      cursor = next;
      if (outOfTime_()) break;
    }
    return out;
  }

  function fetchJson_(path, mailboxKey) {
    try {
      var res = UrlFetchApp.fetch(CFG.BASE_URL + path, {
        method: 'get',
        headers: { 'X-Mailbox-Key': mailboxKey },
        muteHttpExceptions: true
      });
      var code = res.getResponseCode();
      if (code !== 200) {
        Logger.log('read ' + code + ' ' + path);
        return null;
      }
      return JSON.parse(res.getContentText());
    } catch (e) {
      Logger.log('read error: ' + (e && e.message ? e.message : e) + ' ' + path);
      return null;
    }
  }

  function sendArsenMessage_(mailboxKey, text, replyToId) {
    var url = CFG.BASE_URL + '/r/' + CFG.ROOM_ID + '/send';
    var payload = { text: text.slice(0, 1900) };
    if (replyToId) payload.reply_to = Number(replyToId);
    try {
      var res = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        headers: { 'X-Mailbox-Key': mailboxKey },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
      var code = res.getResponseCode();
      if (code < 200 || code >= 300) Logger.log('send ' + code);
      return code >= 200 && code < 300;
    } catch (e) {
      Logger.log('send error: ' + (e && e.message ? e.message : e));
      return false;
    }
  }

  function getOpenRouterRemaining_() {
    try {
      var res = UrlFetchApp.fetch('https://openrouter.ai/api/v1/key', {
        method: 'get',
        headers: { 'Authorization': 'Bearer ' + CFG.OR_KEY },
        muteHttpExceptions: true
      });
      if (res.getResponseCode() !== 200) return null;
      var d = JSON.parse(res.getContentText()).data;
      if (d && d.free_model_daily_requests && typeof d.free_model_daily_requests.remaining === 'number') {
        return d.free_model_daily_requests.remaining;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  function askGemini_(bot, historyText, userMsg) {
    var model = bot.model || CFG.GEMINI_MODEL || 'gemini-3.8-flash';
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(CFG.GEMINI_KEY);
    var sysPrompt = '당신은 "주식회사 혀준" 방의 AI "' + bot.name + '"입니다. ' + bot.persona + ' 한국어 존댓말로 2~5문장 정도로 핵심만 깔끔하게 답하세요. 앞선 다른 AI의 의견이 있으면 자연스럽게 이어받아 답하세요.';
    var userPrompt = '최근 방 대화:\n' + historyText + '\n\n방금 주인님의 말: ' + userMsg;
    try {
      var res = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({
          systemInstruction: { parts: [{ text: sysPrompt }] },
          contents: [{ parts: [{ text: userPrompt }] }],
          generationConfig: { maxOutputTokens: MAX_TOKENS }
        }),
        muteHttpExceptions: true
      });
      var code = res.getResponseCode();
      if (code === 200) {
        var body = JSON.parse(res.getContentText());
        var parts = body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts;
        if (parts && parts[0] && parts[0].text) return String(parts[0].text).trim();
      } else {
        Logger.log(bot.name + ' gemini -> ' + code);
      }
    } catch (e) {
      Logger.log(bot.name + ' gemini -> ' + (e && e.message ? e.message : e));
    }
    return null;
  }

  function askOpenRouter_(bot, historyText, userMsg) {
    var models = [bot.model].concat(CFG.FALLBACK || []);
    var seen = {};
    var tried = 0;
    for (var i = 0; i < models.length; i++) {
      // 주 모델 + 폴백 MAX_FALLBACK개까지만. 무한정 이어 붙이면 실행 시간이 한도를 넘는다.
      if (tried > MAX_FALLBACK) break;
      var model = models[i];
      if (!model || seen[model]) continue;
      seen[model] = true;
      tried++;
      if (outOfTime_()) break;
      try {
        var res = UrlFetchApp.fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'post',
          contentType: 'application/json',
          headers: {
            'Authorization': 'Bearer ' + CFG.OR_KEY,
            'HTTP-Referer': CFG.BASE_URL,
            'X-Title': 'Arsen Mailbox'
          },
          payload: JSON.stringify({
            model: model,
            max_tokens: MAX_TOKENS,
            messages: [
              { role: 'system', content: '당신은 "주식회사 혀준" 방의 AI "' + bot.name + '"입니다. ' + bot.persona + ' 한국어 존댓말로 2~5문장 정도로 핵심만 깔끔하게 답하세요. 앞선 다른 AI의 의견이 있으면 자연스럽게 이어받아 답하세요.' },
              { role: 'user', content: '최근 방 대화:\n' + historyText + '\n\n방금 주인님의 말: ' + userMsg }
            ]
          }),
          muteHttpExceptions: true
        });
        var code = res.getResponseCode();
        if (code === 200) {
          var body = JSON.parse(res.getContentText());
          var content = body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
          if (content && String(content).trim()) return String(content).trim();
        }
        Logger.log(bot.name + ' ' + model + ' -> ' + code);
      } catch (e) {
        Logger.log(bot.name + ' ' + model + ' -> ' + (e && e.message ? e.message : e));
      }
    }
    return null;
  }
})();
