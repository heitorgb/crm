import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  formatClientUpdate,
  formatSummaryUpdate,
  normalizeMultiline,
  normalizeSingleLine,
  truncateUtf16,
} from './client-update-message.mjs';

const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 15000;
const RETRY_DELAYS_MS = [2000, 5000];
const VALID_SHA = /^[0-9a-f]{7,64}$/i;
const MERGE_PULL_REQUEST = /^Merge pull request #(\d+) from ([^\s/]+)\/(\S+)/i;
const MERGE_BRANCH =
  /^Merge (?:remote-tracking )?branch '([^']+)'(?: of [^\s]+)?(?: into ([^\s]+))?/i;
const SQUASH_PULL_REQUEST = /\(#(\d+)\)\s*$/;
const FATAL_CODES = new Set([
  'WEBHOOK_UNAUTHORIZED',
  'MODULE_DISABLED',
  'WEBHOOK_INTEGRATION_NOT_FOUND',
  'WEBHOOK_INTEGRATION_INACTIVE',
  'WEBHOOK_INSTANCE_UNAVAILABLE',
  'WEBHOOK_GROUP_INVALID',
]);

export function cleanBranchName(value) {
  return normalizeSingleLine(value)
    .replace(/^refs\/heads\//, '')
    .replace(/^(?:origin|upstream)\//, '');
}

export function splitCommitMessage(value) {
  const normalized = normalizeMultiline(value);
  if (!normalized) {
    return { title: '', body: '' };
  }

  const newlineIndex = normalized.indexOf('\n');
  const title =
    newlineIndex === -1
      ? normalizeSingleLine(normalized)
      : normalizeSingleLine(normalized.slice(0, newlineIndex));
  let body = newlineIndex === -1 ? '' : normalized.slice(newlineIndex + 1);
  body = body
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '');

  if (title && body) {
    const [firstLine, ...remainingLines] = body.split('\n');
    if (normalizeSingleLine(firstLine) === title) {
      body = remainingLines.join('\n').replace(/^\n+/, '').replace(/\n+$/, '');
    }
  }

  return { title, body };
}

export function parseMergeInfo(title) {
  const pullRequest = title.match(MERGE_PULL_REQUEST);
  if (pullRequest) {
    return {
      kind: 'pull_request',
      number: Number(pullRequest[1]),
      source: cleanBranchName(pullRequest[3]),
      destination: null,
    };
  }

  const branch = title.match(MERGE_BRANCH);
  if (branch) {
    return {
      kind: 'branch',
      number: null,
      source: cleanBranchName(branch[1]),
      destination: branch[2] ? cleanBranchName(branch[2]) : null,
    };
  }

  return null;
}

export function squashPullRequestNumber(title) {
  const match = title.match(SQUASH_PULL_REQUEST);
  return match ? Number(match[1]) : null;
}

export function classifyPushCommits(commits) {
  const list = Array.isArray(commits) ? commits : [];
  const result = {
    mergeSources: [],
    changeTitles: [],
    known: [],
    invalid: [],
    pullRequestMerges: [],
    squashMerges: [],
  };

  for (let index = 0; index < list.length; index += 1) {
    const commit = list[index] ?? {};
    const sha = normalizeSingleLine(commit.id);
    const position = `[${index + 1}/${list.length}]`;

    if (commit.distinct === false) {
      result.known.push(position);
      continue;
    }
    if (!VALID_SHA.test(sha)) {
      result.invalid.push(position);
      continue;
    }

    const { title } = splitCommitMessage(commit.message);
    const merge = parseMergeInfo(title);

    if (
      merge?.kind === 'branch' &&
      merge.source &&
      merge.source.toLowerCase() !== 'main' &&
      (!merge.destination || merge.destination.toLowerCase() === 'main')
    ) {
      result.mergeSources.push(merge.source);
      continue;
    }

    if (merge) {
      result.pullRequestMerges.push(position);
      continue;
    }

    const squashNumber = squashPullRequestNumber(title);
    if (squashNumber) {
      result.squashMerges.push({ position, number: squashNumber });
      continue;
    }

    if (title) {
      result.changeTitles.push(title);
    }
  }

  return result;
}

export function requireWebhookConfig() {
  const url = process.env.CRM_WEBHOOK_URL_GUSTAVO?.trim();
  const token = process.env.CRM_WEBHOOK_TOKEN_GUSTAVO?.trim();
  if (!url || !token) {
    throw new Error(
      'Cadastre os secrets CRM_WEBHOOK_URL_GUSTAVO e CRM_WEBHOOK_TOKEN_GUSTAVO no repositório.',
    );
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('CRM_WEBHOOK_URL_GUSTAVO não contém uma URL válida.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('CRM_WEBHOOK_URL_GUSTAVO deve usar HTTPS.');
  }
  return { url, token };
}

export function idempotencyKeyFor(repository, reference) {
  const digest = crypto
    .createHash('sha256')
    .update(`${repository}\nmain\n${reference}`)
    .digest('hex');
  return `github-crm-client-update:${digest}`;
}

function parseRetryAfter(response) {
  const value = response.headers.get('retry-after');
  if (!value) {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30000);
  }
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(date - Date.now(), 0), 30000);
  }
  return null;
}

async function sendOnce(url, token, payload, idempotencyKey) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return {
    status: response.status,
    data,
    retryAfterMs: parseRetryAfter(response),
  };
}

function isRetryable(status, code) {
  if (status === 408 || status === 429) {
    return true;
  }
  if (status === 409 && code === 'WEBHOOK_EXECUTION_IN_PROGRESS') {
    return true;
  }
  if (status >= 500 && status <= 599) {
    return code !== 'WEBHOOK_EXECUTION_FAILED';
  }
  return false;
}

function describeFailure(result) {
  if (!result.status) {
    return result.message ?? 'falha de rede';
  }
  const code = result.code ? ` ${result.code}` : '';
  const message = result.message ? ` - ${truncateUtf16(result.message, 300)}` : '';
  return `HTTP ${result.status}${code}${message}`;
}

async function sendWithRetry(url, token, payload, idempotencyKey) {
  let last = {
    ok: false,
    status: 0,
    code: null,
    message: 'falha de rede',
    fatal: false,
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await sendOnce(url, token, payload, idempotencyKey);
      const code = typeof response.data?.code === 'string' ? response.data.code : null;
      const message = typeof response.data?.message === 'string' ? response.data.message : null;

      if (response.status >= 200 && response.status < 300) {
        return { ok: true, status: response.status, code, message, fatal: false };
      }

      last = {
        ok: false,
        status: response.status,
        code,
        message,
        fatal:
          FATAL_CODES.has(code) ||
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404,
      };

      if (attempt >= MAX_ATTEMPTS || !isRetryable(response.status, code)) {
        return last;
      }

      const delay =
        response.retryAfterMs ?? RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS.at(-1);
      console.log(
        `Tentativa ${attempt}/${MAX_ATTEMPTS} falhou (HTTP ${response.status}${code ? ` ${code}` : ''}); nova tentativa em ${Math.round(delay / 1000)}s.`,
      );
      await sleep(delay);
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      last = {
        ok: false,
        status: 0,
        code: null,
        message: timedOut ? 'timeout na requisição' : 'falha de rede',
        fatal: false,
      };

      if (attempt >= MAX_ATTEMPTS) {
        return last;
      }

      const delay = RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS.at(-1);
      console.log(
        `Tentativa ${attempt}/${MAX_ATTEMPTS} falhou (${last.message}); nova tentativa em ${Math.round(delay / 1000)}s.`,
      );
      await sleep(delay);
    }
  }

  return last;
}

async function deliver(repository, reference, message, description) {
  const { url, token } = requireWebhookConfig();
  const idempotencyKey = idempotencyKeyFor(repository, reference);

  console.log(`Notificando o cliente sobre ${description}...`);
  const result = await sendWithRetry(url, token, { message }, idempotencyKey);

  if (result.ok) {
    console.log(`Cliente notificado sobre ${description} (HTTP ${result.status}).`);
    return;
  }

  console.error(
    `Falha ao notificar o cliente sobre ${description}: ${describeFailure(result)}`,
  );
  if (result.fatal) {
    console.error('Erro de configuração ou integração do webhook; interrompendo.');
  }
  process.exitCode = 1;
}

export async function handlePullRequest(event) {
  const action = normalizeSingleLine(event.action);
  const pullRequest = event.pull_request ?? {};

  if (action !== 'closed' || pullRequest.merged !== true) {
    console.log('Pull Request não integrado; nada a notificar.');
    return;
  }

  const repository = normalizeSingleLine(event.repository?.full_name);
  const destination = cleanBranchName(pullRequest.base?.ref);
  if (!repository || destination.toLowerCase() !== 'main') {
    console.log('Pull Request sem integração identificável em main; nada a notificar.');
    return;
  }

  const number = Number.isInteger(pullRequest.number) ? pullRequest.number : null;
  const mergeSha = normalizeSingleLine(pullRequest.merge_commit_sha);
  if (!number && !VALID_SHA.test(mergeSha)) {
    console.error('Pull Request integrado sem número ou commit de merge; nada a notificar.');
    return;
  }

  const formatted = formatClientUpdate({
    title: pullRequest.title,
    body: pullRequest.body,
  });

  if (!formatted.hasContent || !formatted.message) {
    console.log(
      'Pull Request sem conteúdo relevante para o cliente (categorias vazias); nada a notificar.',
    );
    return;
  }

  const reference = VALID_SHA.test(mergeSha) ? mergeSha : `pull-request-${number}`;

  console.log(
    `Descrição interpretada no modo "${formatted.mode}" com ${formatted.sections.length} categoria(s).`,
  );

  await deliver(
    repository,
    reference,
    formatted.message,
    `o Pull Request ${number ? `#${number}` : reference} integrado em main`,
  );
}

export async function handlePush(event) {
  if (event.deleted === true) {
    console.log('Push de exclusão de branch ignorado.');
    return;
  }

  const repository = normalizeSingleLine(event.repository?.full_name);
  const branch = cleanBranchName(event.ref);
  const after = normalizeSingleLine(event.after);

  if (branch.toLowerCase() !== 'main') {
    console.log(
      `Push em ${branch || 'branch desconhecida'} não é merge em main; nada a notificar.`,
    );
    return;
  }

  const commits = Array.isArray(event.commits) ? event.commits : [];
  if (commits.length === 0) {
    console.log('Push sem commits novos; nada a notificar.');
    return;
  }

  const classified = classifyPushCommits(commits);

  for (const position of classified.known) {
    console.log(`${position} Commit já conhecido no push; ignorado.`);
  }
  for (const position of classified.invalid) {
    console.error(`${position} Commit sem hash válido; ignorado.`);
  }
  for (const position of classified.pullRequestMerges) {
    console.log(
      `${position} Commit automático de merge de Pull Request ignorado; a notificação é gerada pelo evento pull_request.`,
    );
  }
  for (const { position, number } of classified.squashMerges) {
    console.log(
      `${position} Commit de squash do Pull Request #${number} ignorado; a notificação é gerada pelo evento pull_request.`,
    );
  }

  if (classified.mergeSources.length === 0) {
    console.log('Push sem merge de branch em main; nada a notificar ao cliente.');
    return;
  }

  if (classified.changeTitles.length === 0) {
    console.log('Push sem conteúdo relevante para o cliente; nada a notificar.');
    return;
  }

  const uniqueTitles = [...new Set(classified.changeTitles)];
  const summary = uniqueTitles.map((title) => `• ${title}`).join('\n');
  const message = formatSummaryUpdate(summary);
  if (!message) {
    console.log('Push sem conteúdo relevante para o cliente; nada a notificar.');
    return;
  }

  const reference = VALID_SHA.test(after)
    ? after
    : classified.mergeSources.map((source) => normalizeSingleLine(source)).join(',');

  await deliver(
    repository,
    reference,
    message,
    `o merge de ${classified.mergeSources.join(', ')} em main`,
  );
}

export async function main() {
  if (!process.env.GITHUB_EVENT_PATH) {
    throw new Error('GITHUB_EVENT_PATH não foi informado.');
  }

  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const eventName = normalizeSingleLine(process.env.GITHUB_EVENT_NAME) || 'push';

  if (eventName === 'pull_request') {
    await handlePullRequest(event);
    return;
  }
  if (eventName !== 'push') {
    console.log(`Evento ${eventName} ignorado.`);
    return;
  }

  await handlePush(event);
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invokedPath && import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Erro desconhecido.');
    process.exitCode = 1;
  });
}
