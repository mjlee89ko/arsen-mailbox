(function () {
  var props = PropertiesService.getScriptProperties();
  var rawCfg = props.getProperty('BOT_CFG');
  if (!rawCfg) {
    Logger.log('Missing BOT_CFG in ScriptProperties');
    return;
  }
  var CFG = JSON.parse(rawCfg);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    var lastDoneId = Number(props.getProperty('LAST_HUMAN_MSG_ID') || '0');
    var rrIndex = Number(props.getProperty('RR_INDEX') || '0');

    var msgs = fetchMessages_(CFG.READ_KEY);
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
      var sender = cm.sender_name || cm.name || (cm.kind === 'human' ? '주인' : 'AI');
      contextLines.push(sender + ': ' + (cm.body || cm.text || ''));
    }

    for (var t = 0; t < targets.length; t++) {
      var bot = targets[t];
      var reply = null;
      if (bot.provider === 'gemini') {
        if (!CFG.GEMINI_KEY) continue;
        fetchMessages_(bot.key);
        reply = askGemini_(bot, contextLines.join('\n'), text);
      } else {
        if (orLow) continue;
        fetchMessages_(bot.key);
        reply = askOpenRouter_(bot, contextLines.join('\n'), text);
      }
      if (reply) {
        var ok = sendArsenMessage_(bot.key, reply, latestHuman.id);
        if (ok) contextLines.push(bot.name + ': ' + reply);
      }
    }

    props.setProperty('LAST_HUMAN_MSG_ID', String(latestHuman.id));
  } finally {
    lock.releaseLock();
  }

  function fetchMessages_(mailboxKey) {
    var url = CFG.BASE_URL + '/r/' + CFG.ROOM_ID + '/messages?since=0';
    var res = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: { 'X-Mailbox-Key': mailboxKey },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return null;
    var data = JSON.parse(res.getContentText());
    return data.messages || data.items || (Array.isArray(data) ? data : []);
  }

  function sendArsenMessage_(mailboxKey, text, replyToId) {
    var url = CFG.BASE_URL + '/r/' + CFG.ROOM_ID + '/send';
    var payload = { text: text.slice(0, 1900) };
    if (replyToId) payload.reply_to = Number(replyToId);
    var res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Mailbox-Key': mailboxKey },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
    return res.getResponseCode() >= 200 && res.getResponseCode() < 300;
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
          generationConfig: { maxOutputTokens: 900 }
        }),
        muteHttpExceptions: true
      });
      if (res.getResponseCode() === 200) {
        var body = JSON.parse(res.getContentText());
        var parts = body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts;
        if (parts && parts[0] && parts[0].text) return String(parts[0].text).trim();
      }
    } catch (e) {}
    return null;
  }

  function askOpenRouter_(bot, historyText, userMsg) {
    var models = [bot.model].concat(CFG.FALLBACK || []);
    var seen = {};
    for (var i = 0; i < models.length; i++) {
      var model = models[i];
      if (seen[model]) continue;
      seen[model] = true;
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
            max_tokens: 900,
            messages: [
              { role: 'system', content: '당신은 "주식회사 혀준" 방의 AI "' + bot.name + '"입니다. ' + bot.persona + ' 한국어 존댓말로 2~5문장 정도로 핵심만 깔끔하게 답하세요. 앞선 다른 AI의 의견이 있으면 자연스럽게 이어받아 답하세요.' },
              { role: 'user', content: '최근 방 대화:\n' + historyText + '\n\n방금 주인님의 말: ' + userMsg }
            ]
          }),
          muteHttpExceptions: true
        });
        if (res.getResponseCode() === 200) {
          var body = JSON.parse(res.getContentText());
          var content = body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
          if (content && String(content).trim()) return String(content).trim();
        }
      } catch (e) {}
    }
    return null;
  }
})();
