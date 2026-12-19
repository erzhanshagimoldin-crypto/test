'use strict';
// ИИ-репетитор на Claude API. Ответ передаётся в браузер потоком (Server-Sent Events).
const Anthropic = require('@anthropic-ai/sdk');

const MODEL = process.env.AI_MODEL || 'claude-opus-5-5';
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
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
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

module.exports = { streamReply, cleanHistory, aiEnabled, MODEL };
