'use strict';
// ИИ-репетитор. Работает через OpenRouter (если задан OPENROUTER_API_KEY) или напрямую через Claude API.
// Ответ передаётся в браузер потоком (Server-Sent Events).
const Anthropic = require('@anthropic-ai/sdk');

const useOpenRouter = () => Boolean(process.env.OPENROUTER_API_KEY);
const MODEL = process.env.AI_MODEL || 'claude-opus-5-5';
const OPENROUTER_BASE = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
const OPENROUTER_URL = OPENROUTER_BASE + '/chat/completions';

// Модели OpenRouter. OPENROUTER_MODEL — одна модель или несколько через запятую (первая основная,
// остальные запасные). Если не задано, берём бесплатные модели (id с «:free») из списка OpenRouter.
// Список бесплатных моделей меняется, поэтому он загружается с OpenRouter и хранится час.
const FREE_PREFERENCE = ['deepseek', 'qwen', 'llama-3.3-70b', 'llama-4', 'gemini', 'gpt-oss', 'mistral', 'gemma', 'glm', 'kimi'];
let freeCache = { at: 0, ids: [] };
async function openRouterModels() {
  const set = (process.env.OPENROUTER_MODEL || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (set.length) return set.slice(0, 3);
  if (Date.now() - freeCache.at < 3600e3 && freeCache.ids.length) return freeCache.ids;
  const r = await fetch(OPENROUTER_BASE + '/models');
  if (!r.ok) throw new Error(`OpenRouter models: ${r.status}`);
  const { data } = await r.json();
  const free = (data || []).filter(
    (m) => m.id.endsWith(':free') && Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0 && (m.context_length || 0) >= 16000
  );
  const rank = (id) => {
    const i = FREE_PREFERENCE.findIndex((k) => id.includes(k));
    return i < 0 ? FREE_PREFERENCE.length : i;
  };
  free.sort((a, b) => rank(a.id) - rank(b.id) || (b.context_length || 0) - (a.context_length || 0));
  const ids = free.slice(0, 3).map((m) => m.id);
  if (!ids.length) throw new Error('OpenRouter: бесплатных моделей не найдено');
  freeCache = { at: Date.now(), ids };
  console.log('OpenRouter free models:', ids.join(', '));
  return ids;
}
const SYSTEM = `Ты — ИИ-репетитор онлайн-курса «Шежіре» по истории Казахстана для подготовки к ЕНТ.
Отвечай на языке ученика (русский или казахский), понятно и коротко: 3–8 предложений или короткий список, с точными датами и именами.
Опирайся на школьную программу и формат ЕНТ (вопросы с четырьмя вариантами ответа).
Если просят тренировочные вопросы — дай их с вариантами A–D, а ответы с короткими пояснениями помести в конце.
Если не уверен в факте, так и скажи; ничего не выдумывай.
Пиши простым текстом, без Markdown-разметки.
На вопросы не по истории Казахстана и учёбе отвечай вежливо и возвращай разговор к подготовке к ЕНТ.
Ниже, в сообщении «Данные ученика», приведены его результаты по модулям курса — используй их, когда ученик спрашивает, что повторить.`;

const FEEDBACK_PROMPT = `Сделай разбор успеваемости ученика по истории Казахстана к ЕНТ по его результатам выше.
Формат: 1) одна фраза об общем уровне; 2) три темы, которые повторить в первую очередь, с конкретными датами и событиями для каждой; 3) план на неделю по дням, коротко.`;

let client = null;
function getClient() {
  if (!client) client = new Anthropic();
  return client;
}

function aiEnabled() {
  return Boolean(process.env.OPENROUTER_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

// history: [{role:'user'|'assistant', content:string}], последний — от ученика.
function cleanHistory(history) {
  if (!Array.isArray(history)) return null;
  const msgs = history
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-20)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return null;
  return msgs;
}

async function streamReply(res, { progressText, history, mode }) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const context = { role: 'user', content: `Данные ученика (результаты по модулям):\n${progressText}` };
  const ack = { role: 'assistant', content: 'Понял, учту результаты ученика.' };
  const messages =
    mode === 'feedback' ? [{ role: 'user', content: `${context.content}\n\n${FEEDBACK_PROMPT}` }] : [context, ack, ...history];

  const controller = new AbortController();
  res.on('close', () => controller.abort());

  if (useOpenRouter()) return openRouterReply(res, send, messages, controller);

  try {
    const stream = getClient().beta.messages.stream(
      {
        model: MODEL,
        max_tokens: 4000,
        system: SYSTEM,
        output_config: { effort: 'low' },
        // Если модель откажется отвечать, API сам повторит запрос на запасной модели.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        messages,
      },
      { signal: controller.signal }
    );
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') send('text', event.delta.text);
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') send('error', 'ИИ не может ответить на этот вопрос. Переформулируйте его.');
    send('done', {});
  } catch (err) {
    if (controller.signal.aborted) return;
    let msg = 'Не удалось получить ответ. Попробуйте ещё раз.';
    if (err instanceof Anthropic.RateLimitError) msg = 'ИИ сейчас перегружен, попробуйте через минуту.';
    else if (err instanceof Anthropic.AuthenticationError) msg = 'ИИ не настроен: проверьте ANTHROPIC_API_KEY на сервере.';
    console.error('AI error:', err instanceof Anthropic.APIError ? `${err.status} ${err.message}` : err);
    send('error', msg);
  } finally {
    res.end();
  }
}

// OpenRouter: OpenAI-совместимый API, поток приходит строками «data: {...}».
async function openRouterReply(res, send, messages, controller) {
  try {
    const models = await openRouterModels();
    const r = await fetch(OPENROUTER_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
        'X-Title': 'Shezhire ENT',
        ...(process.env.SITE_URL ? { 'HTTP-Referer': process.env.SITE_URL } : {}),
      },
      body: JSON.stringify({
        // Несколько моделей: если первая недоступна или перегружена, OpenRouter отвечает следующей.
        ...(models.length > 1 ? { models } : { model: models[0] }),
        max_tokens: 4000,
        stream: true,
        messages: [{ role: 'system', content: SYSTEM }, ...messages],
      }),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      console.error('OpenRouter error:', r.status, body.slice(0, 500));
      let msg = 'Не удалось получить ответ. Попробуйте ещё раз.';
      if (r.status === 401) msg = 'ИИ не настроен: проверьте OPENROUTER_API_KEY на сервере.';
      else if (r.status === 402) msg = 'На счёте OpenRouter закончились средства.';
      else if (r.status === 429) msg = 'Лимит бесплатного ИИ исчерпан, попробуйте позже.';
      else if (r.status === 400 || r.status === 404) {
        freeCache = { at: 0, ids: [] }; // список бесплатных моделей мог устареть — обновим при следующем запросе
        msg = 'ИИ временно недоступен, попробуйте ещё раз.';
      }
      send('error', msg);
      return;
    }
    const decoder = new TextDecoder();
    let buf = '';
    let done = false;
    for await (const chunk of r.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue; // комментарии «: OPENROUTER PROCESSING» пропускаем
        const data = line.slice(5).trim();
        if (data === '[DONE]') { done = true; break; }
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) {
          console.error('OpenRouter stream error:', j.error);
          send('error', 'Не удалось получить ответ. Попробуйте ещё раз.');
          return;
        }
        const text = j.choices?.[0]?.delta?.content;
        if (text) send('text', text);
      }
      if (done) break;
    }
    send('done', {});
  } catch (err) {
    if (controller.signal.aborted) return;
    console.error('OpenRouter error:', err);
    send('error', 'Не удалось получить ответ. Попробуйте ещё раз.');
  } finally {
    res.end();
  }
}

module.exports = { streamReply, cleanHistory, aiEnabled, MODEL };
