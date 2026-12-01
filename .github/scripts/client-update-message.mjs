const MAX_MESSAGE_LENGTH = 4096;
const HEADLINE = '🚀 *Nova atualização do CRM*';
const INTRO = 'Uma nova versão do CRM foi publicada com melhorias e correções.';
const FOOTER = 'Qualquer dúvida, é só falar com a gente.';
const TRUNCATION_SUFFIX = '… (mensagem truncada)';
const BULLET = '•';

const SECTION_DEFINITIONS = [
  {
    key: 'permissions',
    title: '🔐 *Permissões de usuários*',
    matches: [/permissoes de usuarios/, /^permissoes\b/, /usuarios e permissoes/],
  },
  {
    key: 'attendance',
    title: '💬 *Atendimento e WhatsApp*',
    matches: [/atendimento/, /\bwhatsapp\b/],
  },
  {
    key: 'orders',
    title: '📦 *Gestão de pedidos*',
    matches: [/gestao de pedidos/, /^pedidos\b/, /\bpedidos\b/],
  },
  {
    key: 'integrations',
    title: '🔗 *Integrações e Webhooks*',
    matches: [/integracoes/, /\bwebhooks?\b/],
  },
  {
    key: 'experience',
    title: '📱 *Experiência de utilização*',
    matches: [/experiencia/, /utilizacao/],
  },
  {
    key: 'fixes',
    title: '🛠️ *Correções e melhorias*',
    matches: [/correcoes/, /melhorias/],
  },
];

const SUMMARY_KEY = 'summary';
const INTERNAL_KEY = 'internal';

const PLACEHOLDER_PATTERNS = [
  /^descreva\b/,
  /^describe\b/,
  /^informe\b/,
  /^adicione\b/,
  /^preencha\b/,
  /^informacoes tecnicas que nao devem ser enviadas/,
  /^nao se aplica$/,
  /^sem alteracoes$/,
  /^sem novidades$/,
  /^n\/?a$/,
  /^nenhum(a)?$/,
  /^-+$/,
];

export const CLIENT_UPDATE_LIMITS = Object.freeze({ MAX_MESSAGE_LENGTH });
export const CLIENT_UPDATE_COPY = Object.freeze({ HEADLINE, INTRO, FOOTER });

function deaccent(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function normalizeMultiline(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

export function normalizeSingleLine(value) {
  return normalizeMultiline(value).replace(/\s+/g, ' ').trim();
}

export function truncateUtf16(text, maxLength) {
  let result = '';
  for (const character of String(text ?? '')) {
    if (result.length + character.length > maxLength) {
      break;
    }
    result += character;
  }
  return result;
}

export function cleanPullRequestBody(value) {
  return normalizeMultiline(value)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function headingKey(text) {
  return deaccent(normalizeSingleLine(text))
    .toLowerCase()
    .replace(/^[^a-z0-9]+/, '')
    .replace(/^\d+[.)]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function classifyHeading(text) {
  const normalized = headingKey(text);
  if (!normalized) {
    return null;
  }
  if (normalized.includes('resumo da atualizacao') || normalized === 'resumo') {
    return SUMMARY_KEY;
  }
  if (normalized.includes('alteracoes internas')) {
    return INTERNAL_KEY;
  }
  for (const definition of SECTION_DEFINITIONS) {
    if (definition.matches.some((pattern) => pattern.test(normalized))) {
      return definition.key;
    }
  }
  return null;
}

const MARKDOWN_HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const BOLD_HEADING = /^\s{0,3}\*\*(.+?)\*\*\s*:?\s*$/;

function parseHeading(line) {
  const markdown = line.match(MARKDOWN_HEADING);
  if (markdown) {
    return {
      level: markdown[1].length,
      text: markdown[2].replace(/\s*#+\s*$/, '').trim(),
    };
  }

  const bold = line.match(BOLD_HEADING);
  if (bold && classifyHeading(bold[1])) {
    return { level: 1, text: bold[1].trim() };
  }

  return null;
}

function extractSections(body) {
  const lines = cleanPullRequestBody(body).split('\n');
  const sections = [];
  let current = null;

  for (const line of lines) {
    const heading = parseHeading(line);
    if (!heading) {
      if (current) {
        current.lines.push(line);
      }
      continue;
    }

    const key = classifyHeading(heading.text);
    if (key) {
      current = { key, level: heading.level, lines: [] };
      sections.push(current);
      continue;
    }

    if (current && heading.level <= current.level) {
      current = null;
    }
  }

  return sections;
}

function extractItems(lines) {
  const items = [];
  let paragraph = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) {
      return;
    }
    items.push(paragraph.join(' '));
    paragraph = [];
  };

  for (const rawLine of lines) {
    const line = String(rawLine ?? '').replace(/[ \t]+$/g, '');
    if (!line.trim()) {
      flushParagraph();
      continue;
    }

    if (/^\s{2,}\S/.test(line) && items.length > 0) {
      const continuation = normalizeSingleLine(line);
      if (continuation) {
        items[items.length - 1] = `${items[items.length - 1]} ${continuation}`.trim();
      }
      continue;
    }

    const bullet = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      flushParagraph();
      const content = normalizeSingleLine(bullet[1]);
      if (content) {
        items.push(content);
      }
      continue;
    }

    paragraph.push(normalizeSingleLine(line));
  }

  flushParagraph();
  return items.filter(Boolean);
}

function cleanupItem(value) {
  let text = String(value ?? '');
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/^\[[ xX]\]\s*/, '');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/<\/?[a-z][^>]*>/gi, ' ');
  text = text.replace(/`+/g, '');
  text = text.replace(/\*\*(.+?)\*\*/g, '$1');
  text = text.replace(/__(.+?)__/g, '$1');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,;:!?])/g, '$1$2');
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,;:!?])/g, '$1$2');
  text = text.replace(/~~(.+?)~~/g, '$1');
  text = normalizeSingleLine(text);
  text = text.replace(/^[-–—:;,.]+/, '').trim();
  return text;
}

function isPlaceholder(text) {
  const normalized = deaccent(text).toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return true;
  }
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(normalized));
}

function itemFingerprint(text) {
  return deaccent(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function collectItems(sectionLines) {
  const items = [];
  for (const rawItem of extractItems(sectionLines)) {
    const cleaned = cleanupItem(rawItem);
    if (!cleaned || isPlaceholder(cleaned)) {
      continue;
    }
    items.push(cleaned);
  }
  return items;
}

export function parsePullRequestBody(body) {
  const rawSections = extractSections(body);
  const collected = new Map();
  const seen = new Set();
  let summary = '';

  for (const section of rawSections) {
    if (section.key === INTERNAL_KEY) {
      continue;
    }

    const items = collectItems(section.lines);

    if (section.key === SUMMARY_KEY) {
      if (!summary && items.length > 0) {
        summary = items.join(' ');
      }
      continue;
    }

    const definition = SECTION_DEFINITIONS.find(({ key }) => key === section.key);
    if (!definition) {
      continue;
    }

    const accepted = [];
    for (const item of items) {
      const fingerprint = itemFingerprint(item);
      if (!fingerprint || seen.has(fingerprint)) {
        continue;
      }
      seen.add(fingerprint);
      accepted.push(item);
    }
    if (accepted.length === 0) {
      continue;
    }

    const existing = collected.get(section.key);
    if (existing) {
      existing.items.push(...accepted);
    } else {
      collected.set(section.key, {
        key: section.key,
        title: definition.title,
        items: accepted,
      });
    }
  }

  const sections = SECTION_DEFINITIONS.map(({ key }) => collected.get(key)).filter(Boolean);

  return {
    hasTemplate: rawSections.length > 0,
    sections,
    summary,
  };
}

function fitContent(sections, budget) {
  let content = '';
  let truncated = false;

  for (const section of sections) {
    if (truncated) {
      break;
    }
    if (!section.items.length) {
      continue;
    }

    const sectionSeparator = content ? '\n\n' : '';
    const header = `${section.title}\n`;
    const fullSection = `${header}${section.items
      .map((item) => `${BULLET} ${item}`)
      .join('\n')}`;

    if (content.length + sectionSeparator.length + fullSection.length <= budget) {
      content += `${sectionSeparator}${fullSection}`;
      continue;
    }

    const headerCandidate = `${content}${sectionSeparator}${header}`;
    if (budget - headerCandidate.length < 3) {
      truncated = true;
      break;
    }
    content = headerCandidate;

    for (const item of section.items) {
      const line = `${BULLET} ${item}`;
      const needsNewline = content.endsWith('\n') ? 0 : 1;
      if (content.length + needsNewline + line.length <= budget) {
        content += `${needsNewline ? '\n' : ''}${line}`;
        continue;
      }

      const available = budget - content.length - needsNewline;
      if (available > 0) {
        const partial = truncateUtf16(line, available).trimEnd();
        if (partial) {
          content += `${needsNewline ? '\n' : ''}${partial}`;
        }
      }
      truncated = true;
      break;
    }

    truncated = true;
  }

  content = content.replace(/\s+$/g, '').replace(/\n?•\s*$/, '');

  return { content, truncated };
}

function buildDetailedMessage(sections) {
  const content = sections
    .filter((section) => section.items.length > 0)
    .map(
      (section) =>
        `${section.title}\n${section.items.map((item) => `${BULLET} ${item}`).join('\n')}`,
    )
    .join('\n\n');

  if (!content) {
    return null;
  }

  const head = `${HEADLINE}\n\n${INTRO}`;
  const tail = `\n\n${FOOTER}`;
  const full = `${head}\n\n${content}${tail}`;
  if (full.length <= MAX_MESSAGE_LENGTH) {
    return full;
  }

  const suffix = `\n\n${TRUNCATION_SUFFIX}`;
  const budget = MAX_MESSAGE_LENGTH - head.length - 2 - suffix.length - tail.length;
  if (budget <= 0) {
    return truncateUtf16(`${head}${tail}`, MAX_MESSAGE_LENGTH);
  }

  const fitted = fitContent(sections, budget);
  if (!fitted.content) {
    return null;
  }

  const suffixBlock = fitted.truncated ? suffix : '';
  return `${head}\n\n${fitted.content}${suffixBlock}${tail}`;
}

function renderLegacyMessage(fields) {
  const blocks = [HEADLINE, INTRO];
  if (fields.title) {
    blocks.push(`📌 *${fields.title}*`);
  }
  if (fields.summary) {
    blocks.push(fields.summary);
  }
  blocks.push(FOOTER);
  return blocks.join('\n\n');
}

function buildLegacyMessage(fields) {
  const title = truncateUtf16(normalizeSingleLine(fields.title), 200);
  const summary = normalizeMultiline(fields.summary);
  const full = renderLegacyMessage({ title, summary });
  if (full.length <= MAX_MESSAGE_LENGTH) {
    return full;
  }

  const suffix = `\n\n${TRUNCATION_SUFFIX}`;
  const template = renderLegacyMessage({ title, summary: '' });
  const available = MAX_MESSAGE_LENGTH - template.length - 2 - suffix.length;
  if (available <= 0) {
    return truncateUtf16(template, MAX_MESSAGE_LENGTH);
  }

  const truncatedSummary = truncateUtf16(summary, available).trimEnd();
  const candidate = renderLegacyMessage({
    title,
    summary: `${truncatedSummary}${suffix}`,
  });
  return candidate.length <= MAX_MESSAGE_LENGTH
    ? candidate
    : truncateUtf16(candidate, MAX_MESSAGE_LENGTH);
}

export function formatSummaryUpdate(summary) {
  const normalized = normalizeMultiline(summary);
  if (!normalized) {
    return null;
  }
  return buildLegacyMessage({ title: null, summary: normalized });
}

export function formatClientUpdate({ title, body } = {}) {
  const parsed = parsePullRequestBody(body);

  if (parsed.hasTemplate) {
    const message = buildDetailedMessage(parsed.sections);
    return {
      message,
      mode: message ? 'template' : 'template-empty',
      hasContent: Boolean(message),
      sections: parsed.sections,
      summary: parsed.summary,
    };
  }

  const legacyTitle = truncateUtf16(normalizeSingleLine(title), 200);
  const legacySummary = cleanPullRequestBody(body);

  if (!legacyTitle && !legacySummary) {
    return {
      message: null,
      mode: 'empty',
      hasContent: false,
      sections: [],
      summary: '',
    };
  }

  return {
    message: buildLegacyMessage({ title: legacyTitle, summary: legacySummary }),
    mode: 'legacy',
    hasContent: true,
    sections: [],
    summary: '',
  };
}
