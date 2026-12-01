#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const ALLOWED_TYPES = [
  'feat',
  'fix',
  'refactor',
  'perf',
  'docs',
  'test',
  'chore',
  'ci',
  'style',
];

export const BODY_REQUIRED_TYPES = new Set(['feat', 'fix', 'refactor', 'perf']);

export const COMMIT_RULES = {
  maxTitleLength: 100,
  recommendedTitleLength: 72,
  minDescriptionLength: 8,
  minBodyLength: 20,
};

const TYPE_WITH_SCOPE = /^([A-Za-z]+)\(([^()]*)\):\s*(.*)$/;
const TYPE_WITHOUT_SCOPE = /^([A-Za-z]+):\s*(.*)$/;
const SCOPE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const AUTO_GENERATED_TITLES = [
  /^Merge (?:branch|remote-tracking branch|pull request) /i,
  /^Revert "/i,
  /^(?:fixup|squash)! /i,
  /^Initial commit$/i,
];

const GENERIC_DESCRIPTIONS = new Set([
  'update',
  'updates',
  'updated',
  'fix',
  'fixes',
  'fixed',
  'change',
  'changes',
  'changed',
  'tweak',
  'tweaks',
  'wip',
  'misc',
  'stuff',
  'improvements',
  'bugfix',
  'bug fix',
  'bug fixes',
  'hotfix',
  'small fixes',
  'minor changes',
  'general updates',
  'ajuste',
  'ajustes',
  'ajustado',
  'ajustada',
  'atualizacao',
  'atualizacoes',
  'atualizado',
  'atualizada',
  'alteracao',
  'alteracoes',
  'alterado',
  'alterada',
  'correcao',
  'correcoes',
  'corrigido',
  'corrigida',
  'melhoria',
  'melhorias',
  'mudanca',
  'mudancas',
  'ajustes finais',
  'ajustes gerais',
  'pequenos ajustes',
  'pequenas correcoes',
  'diversos ajustes',
  'varias alteracoes',
  'melhorias gerais',
  'correcoes gerais',
  'atualizacoes gerais',
]);

const GENERIC_PHRASE_PATTERNS = [
  /^(?:alguns|algumas|pequenos|pequenas|diversos|diversas|varios|varias)\s+(?:ajustes?|alteracoes?|correcoes?|melhorias?|atualizacoes?|mudancas?)$/,
  /^(?:ajustes?|alteracoes?|correcoes?|melhorias?|atualizacoes?|mudancas?)\s+(?:gerais|finais|menores|simples|diversas|diversos|varias|varios)$/,
  /^(?:update|fix|change|tweak)(?:es|ed|s|ing)?\s+(?:files?|stuff|things|code|project|everything)$/,
  /^(?:fix|fixes|fixed)\s+(?:bugs?|issues?)$/,
  /^corrige\s+(?:o\s+)?(?:bug|problema)$/,
  /^arruma\s+(?:o\s+)?(?:bug|problema)$/,
  /^(?:small|minor|general|misc)\s+(?:fixes?|changes?|updates?|tweaks?|improvements?)$/,
];

const SENSITIVE_PATTERNS = [
  /\b(?:password|senha|passwd|api[_-]?key|secret|access[_-]?token|refresh[_-]?token|token)\s*[:=]\s*\S{4,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
];

const PRIVATE_KEY_PATTERN = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;

function deaccent(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalizeSingleLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeComparison(value) {
  return deaccent(value)
    .toLowerCase()
    .replace(/[.!?;:,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitTitleAndBody(raw) {
  const normalized = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

  const firstNewline = normalized.indexOf('\n');
  const title =
    firstNewline === -1
      ? normalizeSingleLine(normalized)
      : normalizeSingleLine(normalized.slice(0, firstNewline));
  const body =
    firstNewline === -1
      ? ''
      : normalized
          .slice(firstNewline + 1)
          .replace(/^\n+/, '')
          .replace(/\n+$/, '')
          .replace(/\n{3,}/g, '\n\n');

  return { title, body };
}

function stripComments(body) {
  return body
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '')
    .replace(/\n{3,}/g, '\n\n');
}

function isGenericDescription(description) {
  const normalized = normalizeComparison(description);
  if (!normalized) {
    return true;
  }
  if (GENERIC_DESCRIPTIONS.has(normalized)) {
    return true;
  }
  return GENERIC_PHRASE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function bodyMetrics(body) {
  const lines = body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const text = lines.join(' ').replace(/\s+/g, ' ').trim();
  return {
    lines,
    text,
    length: text.length,
    longestLine: lines.reduce((longest, line) => Math.max(longest, line.length), 0),
  };
}

function hasModuleInformation(body) {
  const normalized = deaccent(body).toLowerCase();
  return /(^|\n)\s*(?:modulos?(?: afetados?)?|areas? afetadas?|afeta)\s*:/.test(normalized);
}

function hasImpactInformation(body) {
  const normalized = deaccent(body).toLowerCase();
  return /(^|\n)\s*impacto(?: funcional)?\s*:/.test(normalized);
}

function getSensitiveWarnings(message) {
  const warnings = [];
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(message)) {
      warnings.push(
        'Possível informação sensível no commit. Remova senhas, tokens, chaves e credenciais.',
      );
      break;
    }
  }
  return warnings;
}

export function validateCommitMessage(rawMessage, options = {}) {
  const { strict = false, stripComments: shouldStripComments = false } = options;
  let { title, body } = splitTitleAndBody(rawMessage);

  if (shouldStripComments) {
    body = stripComments(body);
  }

  const result = {
    ok: true,
    skipped: false,
    reason: null,
    type: null,
    scope: null,
    description: null,
    title,
    errors: [],
    warnings: [],
  };

  if (AUTO_GENERATED_TITLES.some((pattern) => pattern.test(title))) {
    result.skipped = true;
    result.reason = 'commit gerado automaticamente';
    return result;
  }

  if (!title) {
    result.errors.push('O título do commit não pode ficar vazio.');
  } else {
    if (title.length > COMMIT_RULES.maxTitleLength) {
      result.errors.push(
        `O título tem ${title.length} caracteres; o máximo é ${COMMIT_RULES.maxTitleLength}.`,
      );
    } else if (title.length > COMMIT_RULES.recommendedTitleLength) {
      result.warnings.push(
        `O título tem ${title.length} caracteres; o recomendado é até ${COMMIT_RULES.recommendedTitleLength}.`,
      );
    }

    const withScope = title.match(TYPE_WITH_SCOPE);
    if (withScope) {
      result.type = withScope[1];
      result.scope = withScope[2].trim();
      result.description = withScope[3].trim();
    } else {
      const withoutScope = title.match(TYPE_WITHOUT_SCOPE);
      if (withoutScope) {
        result.type = withoutScope[1];
        result.description = withoutScope[2].trim();
        result.errors.push(
          'Informe o escopo entre parênteses no formato tipo(escopo): descrição.',
        );
      } else {
        result.errors.push('Título inválido. Use o formato tipo(escopo): descrição objetiva.');
      }
    }
  }

  if (result.type) {
    if (result.type !== result.type.toLowerCase()) {
      result.errors.push('O tipo deve ser escrito em minúsculas (ex.: feat, fix, docs).');
    }
    result.type = result.type.toLowerCase();
    if (!ALLOWED_TYPES.includes(result.type)) {
      result.errors.push(
        `Tipo "${result.type}" inválido. Tipos permitidos: ${ALLOWED_TYPES.join(', ')}.`,
      );
    }
  }

  if (result.scope !== null) {
    if (!result.scope) {
      result.errors.push('O escopo não pode ficar vazio.');
    } else if (result.scope !== result.scope.toLowerCase() || !SCOPE_PATTERN.test(result.scope)) {
      result.errors.push(
        'Escopo inválido. Use letras minúsculas, números e hífen (ex.: whatsapp, gestao-pedidos).',
      );
    }
  }

  if (result.description !== null) {
    const description = result.description;
    if (!description) {
      result.errors.push('A descrição não pode ficar vazia.');
    } else {
      if (/[.!?;:,]\s*$/.test(description)) {
        result.errors.push('A descrição não deve terminar com pontuação.');
      }
      const plainDescription = description.replace(/[.!?;:,]+$/g, '').trim();
      if (plainDescription.length < COMMIT_RULES.minDescriptionLength) {
        result.errors.push(
          `A descrição deve ter pelo menos ${COMMIT_RULES.minDescriptionLength} caracteres e explicar o que mudou.`,
        );
      }
      if (isGenericDescription(plainDescription)) {
        result.errors.push(
          'A descrição é genérica. Explique o que mudou (evite update, fix, changes, ajustes, melhorias etc.).',
        );
      }
    }
  }

  const metrics = bodyMetrics(body);
  if (result.type && BODY_REQUIRED_TYPES.has(result.type)) {
    if (!body) {
      result.errors.push(
        `Commits do tipo "${result.type}" exigem um corpo com o resumo das alterações.`,
      );
    } else if (metrics.length < COMMIT_RULES.minBodyLength || metrics.longestLine < 10) {
      result.errors.push(
        'O corpo é curto demais. Descreva as principais alterações, os módulos afetados e o impacto.',
      );
    }
  }

  if (body && normalizeComparison(body) === normalizeComparison(title)) {
    result.errors.push('O corpo deve complementar o título, não repeti-lo.');
  }

  if (body && result.type && BODY_REQUIRED_TYPES.has(result.type)) {
    if (!hasModuleInformation(body)) {
      result.warnings.push(
        'Informe os módulos afetados no corpo (ex.: "Módulos afetados: backend/pedidos, frontend/pedidos").',
      );
    }
    if (!hasImpactInformation(body)) {
      result.warnings.push(
        'Explique o impacto funcional quando aplicável (ex.: "Impacto: pedidos pendentes passam a ser lembrados automaticamente").',
      );
    }
  }

  if (PRIVATE_KEY_PATTERN.test(rawMessage)) {
    result.errors.push(
      'O commit contém uma chave privada. Remova qualquer credencial antes de commitar.',
    );
  }
  result.warnings.push(...getSensitiveWarnings(rawMessage));

  result.ok = result.errors.length === 0 && (!strict || result.warnings.length === 0);
  return result;
}

export function listCommitsInRange(range, options = {}) {
  const output = execFileSync('git', ['rev-list', '--no-merges', '--reverse', range], {
    encoding: 'utf8',
    cwd: options.cwd,
  });
  return output.split('\n').map((line) => line.trim()).filter(Boolean);
}

export function readCommitMessage(sha, options = {}) {
  return execFileSync('git', ['show', '-s', '--format=%B', sha], {
    encoding: 'utf8',
    cwd: options.cwd,
  });
}

export function validateCommitRange(range, options = {}) {
  const { cwd, ...commitOptions } = options;
  return listCommitsInRange(range, { cwd }).map((sha) => ({
    sha,
    ...validateCommitMessage(readCommitMessage(sha, { cwd }), commitOptions),
  }));
}

function printUsage() {
  console.log(`Uso: node .github/scripts/validate-commit-msg.mjs [opções]

Opções:
  --message "texto"     Valida uma mensagem informada diretamente.
  --file <caminho>      Valida um arquivo de mensagem (ex.: .git/COMMIT_EDITMSG).
  --range <A..B>        Valida os commits adicionados no intervalo.
  --strict              Trata avisos como erros.
  --help                Exibe esta ajuda.

Exemplos:
  node .github/scripts/validate-commit-msg.mjs --file .git/COMMIT_EDITMSG
  node .github/scripts/validate-commit-msg.mjs --range origin/desenvolvimento..HEAD
`);
}

function formatLabel(sha) {
  return sha ? sha.slice(0, 7) : 'mensagem';
}

function printResult(label, result) {
  if (result.skipped) {
    console.log(`⏭️  ${label}: ignorado (${result.reason}).`);
    return;
  }

  if (result.ok) {
    console.log(`✅ ${label}: ${result.title}`);
    for (const warning of result.warnings) {
      console.warn(`   ⚠️  ${warning}`);
    }
    return;
  }

  console.error(`❌ ${label}: ${result.title || '(sem título)'}`);
  for (const error of result.errors) {
    console.error(`   - ${error}`);
  }
  for (const warning of result.warnings) {
    console.error(`   ⚠️  ${warning}`);
  }
}

function parseArgs(argv) {
  const options = { strict: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--strict') {
      options.strict = true;
    } else if (argument === '--help' || argument === '-h') {
      options.help = true;
    } else if (argument === '--message' || argument === '--file' || argument === '--range') {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`O argumento ${argument} exige um valor.`);
      }
      options[argument.slice(2)] = value;
      index += 1;
    } else if (!argument.startsWith('--') && !options.file) {
      options.file = argument;
    } else {
      throw new Error(`Argumento desconhecido: ${argument}`);
    }
  }

  const modes = ['message', 'file', 'range'].filter((mode) => options[mode] !== undefined);
  if (modes.length > 1) {
    throw new Error('Use apenas uma opção de validação: --message, --file ou --range.');
  }

  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Erro: ${error.message}`);
    printUsage();
    return 2;
  }

  if (options.help) {
    printUsage();
    return 0;
  }

  if (!options.message && !options.file && !options.range) {
    printUsage();
    return 2;
  }

  const validationOptions = { strict: options.strict };

  if (options.range) {
    let results;
    try {
      results = validateCommitRange(options.range, validationOptions);
    } catch (error) {
      console.error(`Erro ao ler o intervalo "${options.range}": ${error.message}`);
      return 2;
    }

    if (results.length === 0) {
      console.log('Nenhum commit para validar no intervalo informado.');
      return 0;
    }

    for (const result of results) {
      printResult(formatLabel(result.sha), result);
    }

    const invalid = results.filter((result) => !result.ok && !result.skipped).length;
    const skipped = results.filter((result) => result.skipped).length;
    const valid = results.length - invalid - skipped;
    console.log(`\n${valid} válido(s), ${skipped} ignorado(s), ${invalid} inválido(s).`);
    return invalid === 0 ? 0 : 1;
  }

  let message;
  if (options.message !== undefined) {
    message = options.message;
  } else {
    try {
      message = readFileSync(options.file, 'utf8');
    } catch (error) {
      console.error(`Erro ao ler o arquivo "${options.file}": ${error.message}`);
      return 2;
    }
  }

  const result = validateCommitMessage(message, {
    ...validationOptions,
    stripComments: options.file !== undefined,
  });
  printResult(formatLabel(null), result);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
