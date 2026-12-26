const env = require('../../config/env');
const logger = require('../../lib/logger');
const { AppError } = require('../../lib/errors');
const {
  TOOL_DEFINITIONS,
  executeTool,
  loadAuthorizedOrder,
  listCustomerRecentOrders,
} = require('./support.tools');

const UUID_IN_TEXT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const SYSTEM_PROMPT = [
  'You are the Tomato Live customer support assistant.',
  'Always call the provided backend tools to look up real order, payment, delivery, and rider information.',
  'Never invent or guess order IDs, statuses, payment outcomes, ETAs, or rider details.',
  'If an order is not found, state clearly that it could not be found.',
  'Never reveal passwords, secrets, tokens, emails, or internal system errors.',
  'Keep replies concise, clear, and helpful.',
].join(' ');

function extractOrderId(question, explicitOrderId) {
  if (explicitOrderId) return explicitOrderId;
  const match = question.match(UUID_IN_TEXT_RE);
  return match ? match[0] : null;
}

function selectToolsForQuestion(question) {
  const q = question.toLowerCase();
  const tools = new Set(['get_order_status', 'explain_order_status']);
  if (/\b(pay|paid|payment|refund|charge|bill|total|failed)\b/.test(q)) {
    tools.add('get_payment_status');
  }
  if (/\b(rider|driver|courier|who|where|location|gps|map|track)\b/.test(q)) {
    tools.add('get_rider_info');
    tools.add('get_delivery_info');
  }
  if (/\b(deliver|delivery|address|restaurant|eta|arrive|when|pickup|picked)\b/.test(q)) {
    tools.add('get_delivery_info');
  }
  if (/\b(why|explain|mean|next|stuck|happening|status)\b/.test(q)) {
    tools.add('explain_order_status');
  }
  return [...tools];
}

function buildFallbackAnswer(orderId, toolResults, question = '') {
  const byName = new Map(toolResults.map((t) => [t.name, t.result]));
  const statusResult = byName.get('get_order_status');
  if (!statusResult || statusResult.found === false) {
    return `I could not find order ${orderId}. Please check the order ID and try again.`;
  }

  const lines = [];
  const explanation = byName.get('explain_order_status');
  lines.push(
    `Order ${orderId} is currently ${statusResult.status} (payment: ${statusResult.payment_status}, total: ${statusResult.total.toFixed(2)}).`,
  );
  if (explanation?.explanation) lines.push(explanation.explanation);
  if (explanation?.delay_reason && /\b(why|late|delay|delayed|long|slow|stuck|waiting)\b/i.test(question)) {
    lines.push(explanation.delay_reason.detail);
  }
  if (explanation?.next_step) lines.push(`Next step: ${explanation.next_step}`);

  const payment = byName.get('get_payment_status');
  if (payment?.found) {
    const count = payment.events?.length || 0;
    lines.push(`Payment status is ${payment.payment_status}${count ? ` (${count} payment event${count === 1 ? '' : 's'} recorded).` : '.'}`);
  }

  const rider = byName.get('get_rider_info');
  if (rider?.found) {
    if (rider.assigned && rider.message) {
      lines.push(`Rider: ${rider.rider.name}. ${rider.message}`);
    } else if (rider.assigned) {
      const onlineText = rider.rider.is_online ? 'online' : 'currently offline';
      const locText = rider.rider.location
        ? ` Last known location: (${rider.rider.location.lat.toFixed(4)}, ${rider.rider.location.lng.toFixed(4)}).`
        : '';
      lines.push(`Assigned rider: ${rider.rider.name} (${onlineText}).${locText}`);
    } else {
      lines.push('No rider is currently assigned to this order.');
    }
  }

  const delivery = byName.get('get_delivery_info');
  if (delivery?.found && delivery.restaurant_name) {
    lines.push(`Restaurant: ${delivery.restaurant_name}.`);
  }

  return lines.join(' ');
}

async function runFallbackSupport({ orderId, question, actor, fallbackReason }) {
  if (!orderId) {
    const recent = await listCustomerRecentOrders(actor, 5);
    if (recent.length === 0) {
      return {
        answer: 'I could not find any orders associated with your account. Please provide a valid order ID so I can look it up.',
        mode: 'fallback',
        provider: 'fallback',
        fallback_reason: fallbackReason,
        order_id: null,
        tools_used: [],
        data: { recent_orders: [] },
      };
    }
    const summary = recent.map((o) => `${o.id} (${o.status}, payment: ${o.payment_status})`).join('; ');
    return {
      answer: `Please specify an order ID for detailed help. Your recent orders: ${summary}.`,
      mode: 'fallback',
      provider: 'fallback',
      fallback_reason: fallbackReason,
      order_id: null,
      tools_used: [],
      data: { recent_orders: recent },
    };
  }

  const toolNames = selectToolsForQuestion(question);
  const toolsUsed = [];
  for (const name of toolNames) {
    const result = await executeTool(name, { order_id: orderId }, actor);
    toolsUsed.push({ name, result });
    if (result.found === false) break;
  }

  return {
    answer: buildFallbackAnswer(orderId, toolsUsed, question),
    mode: 'fallback',
    provider: 'fallback',
    fallback_reason: fallbackReason,
    order_id: orderId,
    tools_used: toolsUsed,
    data: Object.fromEntries(toolsUsed.map((t) => [t.name, t.result])),
  };
}

async function fetchJsonWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) {
      throw new Error(`AI provider HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function runOpenAiToolLoop({ question, orderId, actor, config }) {
  const baseUrl = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = config.model || 'gpt-4o-mini';
  const timeoutMs = config.timeoutMs || env.AI_TIMEOUT_MS;
  const tools = TOOL_DEFINITIONS.map((def) => ({
    type: 'function',
    function: {
      name: def.name,
      description: def.description,
      parameters: def.parameters,
    },
  }));

  const userContent = orderId ? `Order ID: ${orderId}\nQuestion: ${question}` : question;
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ];
  const toolsUsed = [];

  for (let turn = 0; turn < 5; turn += 1) {
    const completion = await fetchJsonWithTimeout(
      `${baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0 }),
      },
      timeoutMs,
    );

    const message = completion?.choices?.[0]?.message;
    if (!message) throw new Error('AI provider returned empty message');
    const toolCalls = message.tool_calls || [];
    if (toolCalls.length === 0) {
      return {
        answer: message.content || 'I could not generate a response for your request.',
        mode: 'ai',
        provider: 'openai',
        order_id: orderId,
        tools_used: toolsUsed,
        data: Object.fromEntries(toolsUsed.map((t) => [t.name, t.result])),
      };
    }

    messages.push(message);
    for (const call of toolCalls) {
      const name = call.function?.name;
      let args = {};
      try {
        args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        args = {};
      }
      // Always enforce the authenticated actor inside executeTool (never trust model-supplied permissions).
      const result = await executeTool(name, args, actor);
      toolsUsed.push({ name, result });
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
  }

  return {
    answer: orderId ? buildFallbackAnswer(orderId, toolsUsed) : 'Unable to complete tool-calling loop.',
    mode: 'ai',
    provider: 'openai',
    order_id: orderId,
    tools_used: toolsUsed,
    data: Object.fromEntries(toolsUsed.map((t) => [t.name, t.result])),
  };
}

async function runGeminiToolLoop({ question, orderId, actor, config }) {
  const model = config.model || 'gemini-2.0-flash';
  const timeoutMs = config.timeoutMs || env.AI_TIMEOUT_MS;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const functionDeclarations = TOOL_DEFINITIONS.map((def) => ({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
  }));

  const userText = orderId ? `Order ID: ${orderId}\nQuestion: ${question}` : question;
  const contents = [{ role: 'user', parts: [{ text: userText }] }];
  const toolsUsed = [];

  for (let turn = 0; turn < 5; turn += 1) {
    const response = await fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': config.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents,
          tools: [{ functionDeclarations }],
        }),
      },
      timeoutMs,
    );

    const candidate = response?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const functionCalls = parts.filter((p) => p.functionCall);
    if (functionCalls.length === 0) {
      const text = parts.map((p) => p.text).filter(Boolean).join('\n').trim();
      return {
        answer: text || 'I could not generate a response for your request.',
        mode: 'ai',
        provider: 'gemini',
        order_id: orderId,
        tools_used: toolsUsed,
        data: Object.fromEntries(toolsUsed.map((t) => [t.name, t.result])),
      };
    }

    contents.push({ role: 'model', parts });
    const responseParts = [];
    for (const part of functionCalls) {
      const { name, args } = part.functionCall;
      const result = await executeTool(name, args || {}, actor);
      toolsUsed.push({ name, result });
      responseParts.push({
        functionResponse: { name, response: { result } },
      });
    }
    contents.push({ role: 'user', parts: responseParts });
  }

  return {
    answer: orderId ? buildFallbackAnswer(orderId, toolsUsed) : 'Unable to complete tool-calling loop.',
    mode: 'ai',
    provider: 'gemini',
    order_id: orderId,
    tools_used: toolsUsed,
    data: Object.fromEntries(toolsUsed.map((t) => [t.name, t.result])),
  };
}

async function askSupport({ question, orderId: explicitOrderId, actor, aiConfig = null }) {
  const orderId = extractOrderId(question, explicitOrderId);

  // Enforce ownership upfront before sending ANY order data or ID to an external AI provider.
  if (orderId) {
    const check = await loadAuthorizedOrder(orderId, actor);
    if (check.notFound) {
      return {
        answer: `I could not find order ${orderId}. Please check the order ID and try again.`,
        mode: 'fallback',
        provider: 'fallback',
        fallback_reason: 'ORDER_NOT_FOUND',
        order_id: orderId,
        tools_used: [{ name: 'get_order_status', result: { found: false, error: 'Order not found' } }],
        data: { get_order_status: { found: false, error: 'Order not found' } },
      };
    }
  }

  const config = aiConfig || {
    provider: env.AI_PROVIDER,
    apiKey: env.AI_API_KEY,
    model: env.AI_MODEL,
    baseUrl: env.AI_BASE_URL,
    timeoutMs: env.AI_TIMEOUT_MS,
  };

  if (!config.provider || config.provider === 'none' || !config.apiKey) {
    return runFallbackSupport({
      orderId,
      question,
      actor,
      fallbackReason: 'AI_CREDENTIALS_NOT_CONFIGURED',
    });
  }

  try {
    if (config.provider === 'openai' || config.provider === 'gemini') {
      const run = config.provider === 'openai' ? runOpenAiToolLoop : runGeminiToolLoop;
      const result = await run({ question, orderId, actor, config });
      // A reply that no database lookup backs could be invented, so it is never passed on.
      if (result.tools_used.some((t) => t.result.found)) return result;
      return await runFallbackSupport({
        orderId,
        question,
        actor,
        fallbackReason: 'AI_ANSWER_NOT_GROUNDED',
      });
    }
    return await runFallbackSupport({
      orderId,
      question,
      actor,
      fallbackReason: 'UNSUPPORTED_AI_PROVIDER',
    });
  } catch (err) {
    if (err instanceof AppError && err.status === 403) {
      throw err;
    }
    logger.warn({ err, provider: config.provider }, 'AI support provider failed; using deterministic fallback');
    return runFallbackSupport({
      orderId,
      question,
      actor,
      fallbackReason: 'AI_PROVIDER_ERROR',
    });
  }
}

module.exports = { askSupport, extractOrderId };
