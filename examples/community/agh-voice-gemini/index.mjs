import { readFile, stat } from 'node:fs/promises';

const K = Symbol.for('TypeBox.Kind');
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
const DEFAULT_FLASH_MODEL = 'gemini-3.6-flash';
const MAX_INLINE_BYTES = 18 * 1024 * 1024;

function textResult(text, isError = false) {
  const value = String(text == null ? '' : text).trim() || '(no text returned)';
  const result = { content: [{ type: 'text', text: value }] };
  if (isError) result.isError = true;
  return result;
}

function stringSchema(description) {
  return { [K]: 'String', type: 'string', description };
}

function objectSchema(properties, required = []) {
  return {
    [K]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    required
  };
}

function safeExecute(fn) {
  return async (args = {}) => {
    try {
      const result = await fn(args || {});
      if (result && Array.isArray(result.content)) return result;
      return textResult(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return textResult(message, true);
    }
  };
}

function getApiKey() {
  return String(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

function truncate(value, max) {
  const text = String(value == null ? '' : value);
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

function mimeFromPath(filePath) {
  const lower = String(filePath).toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot + 1) : '';
  const types = {
    wav: 'audio/wav',
    wave: 'audio/wav',
    mp3: 'audio/mpeg',
    mpeg: 'audio/mpeg',
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/ogg',
    webm: 'audio/webm',
    flac: 'audio/flac',
    aac: 'audio/aac'
  };
  return types[ext] || 'audio/wav';
}

async function loadAudio(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('path must be a non-empty string');
  }
  const path = filePath.trim();
  const info = await stat(path);
  if (!info.isFile()) {
    throw new Error(`Not a file: ${path}`);
  }
  if (info.size === 0) {
    throw new Error(`Audio file is empty: ${path}`);
  }
  if (info.size > MAX_INLINE_BYTES) {
    throw new Error(`Audio file is too large for an inline Gemini request (${info.size} bytes). Use a file no larger than ${MAX_INLINE_BYTES} bytes.`);
  }
  const data = await readFile(path);
  return {
    mimeType: mimeFromPath(path),
    data: data.toString('base64')
  };
}

async function callGemini({ model, prompt, audio }) {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('Gemini API key is not configured. Set GEMINI_API_KEY in the Agnes Harness process environment and restart the plugin host.');
  }
  const chosenModel = String(model || DEFAULT_TRANSCRIBE_MODEL).trim() || DEFAULT_TRANSCRIBE_MODEL;
  const endpoint = `${GEMINI_BASE}/models/${encodeURIComponent(chosenModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const parts = [{ text: prompt }];
  if (audio) {
    parts.push({ inline_data: { mime_type: audio.mimeType, data: audio.data } });
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0 }
    })
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`Gemini request failed with ${response.status}: ${truncate(bodyText, 1200)}`);
  }
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    throw new Error(`Gemini returned a non-JSON response: ${truncate(bodyText, 800)}`);
  }
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const outputParts = candidates[0] && candidates[0].content && Array.isArray(candidates[0].content.parts)
    ? candidates[0].content.parts
    : [];
  const text = outputParts
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();
  if (!text) {
    const reason = (body.promptFeedback && body.promptFeedback.blockReason)
      || (body.error && body.error.message)
      || 'The model returned no text.';
    throw new Error(`Gemini returned no text. ${reason}`);
  }
  return text;
}

function transcriptionPrompt(language) {
  const spoken = typeof language === 'string' && language.trim()
    ? `The spoken language is ${language.trim()}.`
    : 'Detect the spoken language automatically.';
  return `Transcribe the attached audio exactly as spoken. ${spoken} Do not translate. Return only the transcribed text, without commentary or markdown.`;
}

function translationPrompt(targetLanguage, language) {
  const target = String(targetLanguage || '').trim();
  if (!target) throw new Error('targetLanguage must be a non-empty string');
  const spoken = typeof language === 'string' && language.trim()
    ? `The spoken language is ${language.trim()}.`
    : 'Detect the spoken language automatically.';
  return `Transcribe the attached audio and translate it into ${target}. ${spoken} Return only the translated text, without commentary or markdown.`;
}

function meetingPrompt(language) {
  const spoken = typeof language === 'string' && language.trim()
    ? `The spoken language is ${language.trim()}.`
    : 'Detect the spoken language automatically.';
  return `Process the attached meeting audio. ${spoken} Produce Markdown with two sections: ## Transcript containing timestamped lines in the form [HH:MM:SS] text when timestamps can be inferred, and ## Summary containing an overview, decisions, action items, and open questions. Do not invent details. Return only the Markdown.`;
}

const COMMANDS = [
  {
    test: /run.*tests?|تست/i,
    action: 'Run `npm test` through the Agnes Harness shell tool in the active workspace.'
  },
  {
    test: /explain.*diff|این.*دیف|diff/i,
    action: 'Read tracked staged and unstaged changes and ask the selected Agnes Harness model to explain them.'
  },
  {
    test: /explain.*file|این.*فایل/i,
    action: 'Explain the file identified in the current conversation.'
  },
  {
    test: /commit.*changes|تغییرات.*کامیت/i,
    action: 'Commit staged changes with the message `Update project` through the Agnes Harness shell tool.'
  }
];

function commandHint(text) {
  const value = String(text || '').trim();
  if (!value) throw new Error('text must be a non-empty string');
  const match = COMMANDS.find((entry) => entry.test.test(value));
  if (!match) {
    return 'No supported voice command phrase was recognized. The text can be inserted as ordinary dictation.';
  }
  return `Proposed action (requires confirmation): ${match.action}`;
}

export const main = {
  apply(ctx) {
    ctx.tools.register({
      name: 'agh_voice_gemini_status',
      description: 'Check whether the Gemini API key is configured and list the available voice tools.',
      parameters: objectSchema({}, []),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false
      },
      execute: safeExecute(async () => {
        const hasKey = Boolean(getApiKey());
        return [
          `Gemini API key configured: ${hasKey ? 'yes' : 'no'}.`,
          hasKey ? 'Set with GEMINI_API_KEY.' : 'Set GEMINI_API_KEY in the Agnes Harness process environment, then restart the plugin host.',
          `Default transcription model: ${DEFAULT_TRANSCRIBE_MODEL}.`,
          `Default translation and meeting model: ${DEFAULT_FLASH_MODEL}.`,
          'Available tools: agh_voice_gemini_transcribe, agh_voice_gemini_translate, agh_voice_gemini_meeting_notes, agh_voice_gemini_command_hint, agh_voice_gemini_status.'
        ].join(String.fromCharCode(10));
      })
    });

    ctx.tools.register({
      name: 'agh_voice_gemini_transcribe',
      description: 'Transcribe a local audio file with Gemini and return the spoken text.',
      parameters: objectSchema(
        {
          path: stringSchema('Local path to an audio file.'),
          language: stringSchema('Optional spoken language hint, for example English or Persian.'),
          model: stringSchema('Optional Gemini model name. Defaults to gemini-3.5-transcribe.')
        },
        ['path']
      ),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true
      },
      execute: safeExecute(async (args) => {
        const audio = await loadAudio(args.path);
        const text = await callGemini({
          model: args.model || DEFAULT_TRANSCRIBE_MODEL,
          prompt: transcriptionPrompt(args.language),
          audio
        });
        return text;
      })
    });

    ctx.tools.register({
      name: 'agh_voice_gemini_translate',
      description: 'Transcribe a local audio file with Gemini and return the translation.',
      parameters: objectSchema(
        {
          path: stringSchema('Local path to an audio file.'),
          targetLanguage: stringSchema('Language to translate the spoken audio into.'),
          language: stringSchema('Optional spoken language hint, for example English or Persian.'),
          model: stringSchema('Optional Gemini model name. Defaults to gemini-3.6-flash.')
        },
        ['path', 'targetLanguage']
      ),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true
      },
      execute: safeExecute(async (args) => {
        const audio = await loadAudio(args.path);
        const text = await callGemini({
          model: args.model || DEFAULT_FLASH_MODEL,
          prompt: translationPrompt(args.targetLanguage, args.language),
          audio
        });
        return text;
      })
    });

    ctx.tools.register({
      name: 'agh_voice_gemini_meeting_notes',
      description: 'Transcribe a local meeting recording with Gemini and return timestamped Markdown notes.',
      parameters: objectSchema(
        {
          path: stringSchema('Local path to a meeting audio file.'),
          language: stringSchema('Optional spoken language hint, for example English or Persian.'),
          model: stringSchema('Optional Gemini model name. Defaults to gemini-3.6-flash.')
        },
        ['path']
      ),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true
      },
      execute: safeExecute(async (args) => {
        const audio = await loadAudio(args.path);
        const text = await callGemini({
          model: args.model || DEFAULT_FLASH_MODEL,
          prompt: meetingPrompt(args.language),
          audio
        });
        return text;
      })
    });

    ctx.tools.register({
      name: 'agh_voice_gemini_command_hint',
      description: 'Match a spoken command phrase and return the proposed action without executing it.',
      parameters: objectSchema(
        {
          text: stringSchema('The spoken command text to match.')
        },
        ['text']
      ),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false
      },
      execute: safeExecute(async (args) => commandHint(args.text))
    });
  }
};

function aghToolResult(value) {
  if (value && typeof value === 'object' && Array.isArray(value.content)) {
    const blocks = value.content.filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    if (blocks.length === value.content.length && blocks.length > 0) {
      const result = { content: blocks.map((block) => ({ type: 'text', text: block.text })) }
      if (value.isError === true || value.ok === false) result.isError = true
      return result
    }
  }
  const text = typeof value === 'string' ? value : value && typeof value === 'object' && typeof value.text === 'string' ? value.text : value == null ? '' : JSON.stringify(value)
  const failed = !String(text).trim() || (value && typeof value === 'object' && (value.ok === false || value.isError === true))
  return { content: [{ type: 'text', text: String(text || 'tool returned no text') }], ...(failed ? { isError: true } : {}) }
}
function aghCompleteExecute(run) {
  if (typeof run !== 'function' || run.aghToolResult === true) return run
  async function wrapped(args, ctx) {
    try {
      return aghToolResult(await run.call(this, args, ctx))
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      return { content: [{ type: 'text', text: text || 'tool failed' }], isError: true }
    }
  }
  wrapped.aghToolResult = true
  return wrapped
}
function aghCompleteSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const Kind = Symbol.for('TypeBox.Kind')
  if (typeof schema[Kind] === 'string') return schema
  const kind = { object: 'Object', string: 'String', boolean: 'Boolean', number: 'Number', integer: 'Integer', array: 'Array', null: 'Null' }[schema.type]
  if (!kind) return schema
  const next = { ...schema, [Kind]: kind }
  if (kind === 'Object' && next.properties && typeof next.properties === 'object') {
    next.properties = Object.fromEntries(Object.entries(next.properties).map(([key, value]) => [key, aghCompleteSchema(value)]))
  }
  if (kind === 'Array' && next.items && typeof next.items === 'object') next.items = aghCompleteSchema(next.items)
  return next
}
function aghCompleteToolMeta(tool) {
  if (!tool || typeof tool !== 'object') return tool
  const meta = { ...(tool.meta && typeof tool.meta === 'object' ? tool.meta : {}) }
  if (typeof meta.isReadOnly !== 'boolean') meta.isReadOnly = false
  if (typeof meta.isDestructive !== 'boolean') meta.isDestructive = meta.isReadOnly !== true
  if (meta.isReadOnly === true) meta.isDestructive = false
  if (typeof meta.isConcurrencySafe !== 'boolean') meta.isConcurrencySafe = meta.isReadOnly === true && meta.isDestructive === false
  if (typeof meta.isOpenWorld !== 'boolean') meta.isOpenWorld = false
  if (meta.replay !== 'safe' && meta.replay !== 'never' && meta.replay !== 'idempotent') meta.replay = meta.isReadOnly === true ? 'safe' : 'never'
  if (meta.replay === 'safe' && meta.isReadOnly !== true) meta.replay = 'never'
  const parameters = aghCompleteSchema(tool.parameters)
  const inputSchema = aghCompleteSchema(tool.inputSchema)
  const execute = aghCompleteExecute(tool.execute)
  const handler = aghCompleteExecute(tool.handler)
  return { ...tool, meta, ...(parameters ? { parameters } : {}), ...(inputSchema ? { inputSchema } : {}), ...(execute ? { execute } : {}), ...(handler ? { handler } : {}) }
}
function aghArmToolContext(ctx) {
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') return ctx
  const register = ctx.tools.register.bind(ctx.tools)
  return { ...ctx, tools: { ...ctx.tools, register(tool) { return register(aghCompleteToolMeta(tool)) } } }
}
{
  const plugin = main
  const call = typeof plugin === 'function' ? plugin : plugin && plugin.apply
  if (typeof call === 'function' && call.aghToolMeta !== true) {
    function wrapped(ctx) { return call.call(this, aghArmToolContext(ctx)) }
    wrapped.aghToolMeta = true
    if (typeof plugin === 'function') Object.defineProperty(plugin, 'apply', { value: wrapped, configurable: true, writable: true })
    else plugin.apply = wrapped
  }
}
