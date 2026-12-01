import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIENT_UPDATE_COPY,
  CLIENT_UPDATE_LIMITS,
  formatClientUpdate,
  formatCommitTitlesUpdate,
  prepareCommitItem,
  truncateUtf16,
} from './client-update-message.mjs';
import { classifyPushCommits, handlePullRequest, handlePush, idempotencyKeyFor } from './notify-client-update.mjs';

const { HEADLINE, INTRO, FOOTER } = CLIENT_UPDATE_COPY;
const { MAX_MESSAGE_LENGTH } = CLIENT_UPDATE_LIMITS;

const FULL_TEMPLATE_BODY = `### 🚀 Resumo da atualização

Ajustes de permissões, atendimento e pedidos.

### 🔐 Permissões de usuários

- Configuração individual dos módulos que cada usuário pode acessar.
- Maior controle administrativo sobre os acessos da equipe.

### 💬 Atendimento e WhatsApp

- Filtros de conversas por loja, WhatsApp e situação.
- Melhorias na utilização do atendimento pelo celular.

### 📦 Gestão de pedidos

- Lembretes automáticos para pedidos pendentes.

### 🔗 Integrações e Webhooks

- Possibilidade de utilizar múltiplos grupos do WhatsApp.

### 📱 Experiência de utilização

- Navegação mais rápida entre telas.

### 🛠️ Correções e melhorias

- Corrigido o envio de mensagens duplicadas.

### ⚙️ Alterações internas

- Refatoração do serviço de filas.
- Atualização de dependências.
- Ajustes no pipeline de CI/CD.
`;

function templateBody(overrides = {}) {
  const sections = {
    permissions: '- Descreva as novidades destinadas ao cliente.',
    attendance: '- Descreva as novidades destinadas ao cliente.',
    orders: '- Descreva as novidades destinadas ao cliente.',
    integrations: '- Descreva as novidades destinadas ao cliente.',
    experience: '- Descreva as melhorias de usabilidade.',
    fixes: '- Descreva os problemas corrigidos e melhorias relevantes.',
    internal: '- Informações técnicas que NÃO devem ser enviadas ao cliente.',
  };
  const labels = {
    permissions: '🔐 Permissões de usuários',
    attendance: '💬 Atendimento e WhatsApp',
    orders: '📦 Gestão de pedidos',
    integrations: '🔗 Integrações e Webhooks',
    experience: '📱 Experiência de utilização',
    fixes: '🛠️ Correções e melhorias',
    internal: '⚙️ Alterações internas',
  };
  let body = '### 🚀 Resumo da atualização\n\nDescreva brevemente o objetivo desta atualização.\n';
  for (const key of Object.keys(labels)) {
    body += `\n### ${labels[key]}\n\n${overrides[key] ?? sections[key]}\n`;
  }
  return body;
}

function hasLoneSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('1. PR com todas as categorias preenchidas gera mensagem completa e ordenada', () => {
  const result = formatClientUpdate({
    title: 'feat: melhorias gerais',
    body: FULL_TEMPLATE_BODY,
  });

  const expected = [
    HEADLINE,
    INTRO,
    'Ajustes de permissões, atendimento e pedidos.',
    '🔐 *Permissões de usuários*\n• Configuração individual dos módulos que cada usuário pode acessar.\n• Maior controle administrativo sobre os acessos da equipe.',
    '💬 *Atendimento e WhatsApp*\n• Filtros de conversas por loja, WhatsApp e situação.\n• Melhorias na utilização do atendimento pelo celular.',
    '📦 *Gestão de pedidos*\n• Lembretes automáticos para pedidos pendentes.',
    '🔗 *Integrações e Webhooks*\n• Possibilidade de utilizar múltiplos grupos do WhatsApp.',
    '📱 *Experiência de utilização*\n• Navegação mais rápida entre telas.',
    '🛠️ *Correções e melhorias*\n• Corrigido o envio de mensagens duplicadas.',
    FOOTER,
  ].join('\n\n');

  assert.equal(result.mode, 'template');
  assert.equal(result.hasContent, true);
  assert.equal(result.sections.length, 6);
  assert.equal(result.message, expected);
});

test('2. PR com apenas uma categoria preenchida envia somente essa categoria', () => {
  const result = formatClientUpdate({
    title: 'feat: permissões',
    body: templateBody({
      permissions: '- Novo controle de módulos por usuário.',
    }),
  });

  assert.equal(result.hasContent, true);
  assert.match(result.message, /🔐 \*Permissões de usuários\*\n• Novo controle de módulos por usuário\./);
  assert.doesNotMatch(result.message, /Atendimento e WhatsApp/);
  assert.doesNotMatch(result.message, /Gestão de pedidos/);
  assert.doesNotMatch(result.message, /Integrações e Webhooks/);
  assert.doesNotMatch(result.message, /Experiência de utilização/);
  assert.doesNotMatch(result.message, /Correções e melhorias/);
});

test('3. Categorias vazias ou com texto de exemplo são ignoradas', () => {
  const result = formatClientUpdate({
    title: 'chore: ajustes',
    body: templateBody({
      attendance: '- Filtros de conversas por loja.',
      orders: '-',
    }),
  });

  assert.equal(result.hasContent, true);
  assert.equal(result.sections.length, 1);
  assert.equal(result.sections[0].key, 'attendance');
  assert.doesNotMatch(result.message, /Gestão de pedidos/);
  assert.doesNotMatch(result.message, /Descreva/);
});

test('4. Alterações internas nunca chegam ao cliente', () => {
  const result = formatClientUpdate({
    title: 'refactor: filas',
    body: templateBody({
      internal:
        '- Refatoração do serviço de filas.\n- Alteração na estrutura do banco.\n- Atualização de dependências.\n- Ajustes no pipeline de CI/CD.',
    }),
  });

  assert.equal(result.hasContent, false);
  assert.equal(result.message, null);
  assert.equal(result.mode, 'template-empty');

  const withClientContent = formatClientUpdate({
    title: 'feat: pedidos',
    body: templateBody({
      orders: '- Novo lembrete de pedidos.',
      internal: '- Refatoração interna do módulo de pedidos.\n- Migração de banco de dados.',
    }),
  });

  assert.equal(withClientContent.hasContent, true);
  assert.match(withClientContent.message, /Novo lembrete de pedidos\./);
  assert.doesNotMatch(withClientContent.message, /Refatoração interna/);
  assert.doesNotMatch(withClientContent.message, /Migração de banco/);
  assert.doesNotMatch(withClientContent.message, /CI\/CD/);
});

test('5. Descrição fora do template mantém o comportamento anterior', () => {
  const result = formatClientUpdate({
    title: 'Correção no login',
    body: 'Corrigimos o problema de login e melhoramos a mensagem de erro.',
  });

  assert.equal(result.mode, 'legacy');
  assert.equal(result.hasContent, true);
  assert.equal(
    result.message,
    [
      HEADLINE,
      INTRO,
      '📌 *Correção no login*',
      'Corrigimos o problema de login e melhoramos a mensagem de erro.',
      FOOTER,
    ].join('\n\n'),
  );
});

test('6. Descrição sem conteúdo relevante não gera mensagem', () => {
  assert.equal(formatClientUpdate({ title: '', body: '' }).hasContent, false);
  assert.equal(formatClientUpdate({ title: null, body: null }).hasContent, false);
  assert.equal(
    formatClientUpdate({ title: '', body: '<!-- apenas um comentário -->' }).hasContent,
    false,
  );
  assert.equal(formatClientUpdate({ title: 'vazio', body: templateBody() }).hasContent, false);
  assert.equal(formatCommitTitlesUpdate([]), null);
});

test('7. Acentos, caracteres especiais e emojis são preservados', () => {
  const item =
    'Integração com o WhatsApp ✅ — ações rápidas, notificações e relatórios (ç, ã, é, ü) 🚀🔥';
  const result = formatClientUpdate({
    title: 'feat: integração',
    body: templateBody({ integrations: `- ${item}` }),
  });

  assert.equal(result.hasContent, true);
  assert.ok(result.message.includes(`• ${item}`));
  assert.ok(result.message.includes('🔗 *Integrações e Webhooks*'));
});

test('8. Conteúdo extenso é truncado dentro do limite de 4096 caracteres', () => {
  const items = Array.from(
    { length: 160 },
    (_, index) => `- Melhoria número ${index + 1} com uma descrição razoavelmente longa para ocupar espaço.`,
  ).join('\n');
  const result = formatClientUpdate({
    title: 'feat: muitas melhorias',
    body: templateBody({ fixes: items }),
  });

  assert.equal(result.hasContent, true);
  assert.ok(result.message.length <= MAX_MESSAGE_LENGTH);
  assert.ok(result.message.includes('… (mensagem truncada)'));
  assert.ok(result.message.endsWith(FOOTER));
  assert.equal(hasLoneSurrogate(result.message), false);
});

test('9. Tópicos duplicados aparecem uma única vez', () => {
  const result = formatClientUpdate({
    title: 'feat: filtros',
    body: templateBody({
      attendance: '- Filtros de conversas por loja.\n- Filtros de conversas por loja.',
      orders: '- filtros de conversas por LOJA',
      experience: '- Filtros de conversas por loja!',
    }),
  });

  const occurrences = result.message.match(/Filtros de conversas por loja/gi) ?? [];
  assert.equal(occurrences.length, 1);
  assert.equal(result.sections.length, 1);
  assert.equal(result.sections[0].key, 'attendance');
});

test('10. Formatação da mensagem é preservada', () => {
  const result = formatClientUpdate({
    title: 'feat: pedidos',
    body: templateBody({ orders: '- Lembretes automáticos para pedidos pendentes.' }),
  });

  assert.ok(result.message.startsWith(`${HEADLINE}\n\n${INTRO}\n\n`));
  assert.ok(result.message.endsWith(`\n\n${FOOTER}`));
  assert.ok(result.message.includes('\n\n📦 *Gestão de pedidos*\n• '));
  assert.equal(result.message.split('\n\n')[0], HEADLINE);
  assert.equal(result.message.split('\n\n').at(-1), FOOTER);
});

test('11. Eventos de PR e push não duplicam a notificação do mesmo merge', () => {
  const repository = 'heitorgb/crm';
  const mergeSha = 'a'.repeat(40);

  const pullRequestKey = idempotencyKeyFor(repository, mergeSha);
  const pushKey = idempotencyKeyFor(repository, mergeSha);
  assert.equal(pullRequestKey, pushKey);
  assert.match(pullRequestKey, /^github-crm-client-update:[0-9a-f]{64}$/);

  const pullRequestMerge = classifyPushCommits([
    {
      id: 'b'.repeat(40),
      distinct: true,
      message: `Merge pull request #42 from heitorgb/feat/notificacoes\n\nDetalhes`,
    },
  ]);
  assert.deepEqual(pullRequestMerge.mergeSources, []);
  assert.deepEqual(pullRequestMerge.changeTitles, []);
  assert.equal(pullRequestMerge.pullRequestMerges.length, 1);

  const squashMerge = classifyPushCommits([
    {
      id: 'c'.repeat(40),
      distinct: true,
      message: 'feat: notificações detalhadas (#42)',
    },
  ]);
  assert.deepEqual(squashMerge.mergeSources, []);
  assert.deepEqual(squashMerge.changeTitles, []);
  assert.equal(squashMerge.squashMerges.length, 1);

  const rebaseMerge = classifyPushCommits([
    {
      id: 'd'.repeat(40),
      distinct: true,
      message: 'feat: notificações detalhadas',
    },
  ]);
  assert.deepEqual(rebaseMerge.mergeSources, []);

  const directMerge = classifyPushCommits([
    {
      id: 'e'.repeat(40),
      distinct: true,
      message: "Merge branch 'feature/pedidos' into main",
    },
  ]);
  assert.deepEqual(directMerge.mergeSources, ['feature/pedidos']);
});

test('12. Truncamento respeita caracteres Unicode (sem surrogates órfãos)', () => {
  const items = Array.from(
    { length: 200 },
    (_, index) => `- Item ${index + 1} 🚀🔥😀 com acentuação ção ãéí e mais texto para preencher.`,
  ).join('\n');

  const result = formatClientUpdate({
    title: 'feat: unicode',
    body: templateBody({ fixes: items }),
  });

  assert.ok(result.message.length <= MAX_MESSAGE_LENGTH);
  assert.equal(hasLoneSurrogate(result.message), false);
  assert.ok(result.message.includes('… (mensagem truncada)'));
  assert.ok(result.message.endsWith(FOOTER));

  assert.equal(truncateUtf16('😀😀', 3), '😀');
  assert.equal(truncateUtf16('ação', 3), 'açã');
});

test('compatibilidade: CRLF e comentários HTML são normalizados', () => {
  const body = [
    '### 🔐 Permissões de usuários',
    '<!-- comentário interno -->',
    '- Controle individual de módulos.',
  ].join('\r\n');

  const result = formatClientUpdate({ title: 'feat: crlf', body });
  assert.equal(result.hasContent, true);
  assert.equal(result.message.includes('• Controle individual de módulos.'), true);
  assert.equal(result.message.includes('comentário'), false);
});

test('13. Webhook recebe payload e Idempotency-Key preservados', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.CRM_WEBHOOK_URL_GUSTAVO;
  const originalToken = process.env.CRM_WEBHOOK_TOKEN_GUSTAVO;
  const originalExitCode = process.exitCode;
  const calls = [];

  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  process.env.CRM_WEBHOOK_URL_GUSTAVO = 'https://crm.example.test/webhooks/github';
  process.env.CRM_WEBHOOK_TOKEN_GUSTAVO = 'segredo-de-teste';
  process.exitCode = undefined;

  try {
    await handlePullRequest({
      action: 'closed',
      repository: { full_name: 'heitorgb/crm' },
      pull_request: {
        number: 42,
        merged: true,
        title: 'feat: pedidos',
        body: templateBody({ orders: '- Lembretes automáticos para pedidos pendentes.' }),
        base: { ref: 'main' },
        merge_commit_sha: 'a'.repeat(40),
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) {
      delete process.env.CRM_WEBHOOK_URL_GUSTAVO;
    } else {
      process.env.CRM_WEBHOOK_URL_GUSTAVO = originalUrl;
    }
    if (originalToken === undefined) {
      delete process.env.CRM_WEBHOOK_TOKEN_GUSTAVO;
    } else {
      process.env.CRM_WEBHOOK_TOKEN_GUSTAVO = originalToken;
    }
    process.exitCode = originalExitCode;
  }

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://crm.example.test/webhooks/github');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer segredo-de-teste');
  assert.equal(
    calls[0].init.headers['Idempotency-Key'],
    idempotencyKeyFor('heitorgb/crm', 'a'.repeat(40)),
  );

  const payload = JSON.parse(calls[0].init.body);
  assert.deepEqual(Object.keys(payload), ['message']);
  assert.match(payload.message, /📦 \*Gestão de pedidos\*\n• Lembretes automáticos/);
  assert.doesNotMatch(payload.message, /Alterações internas/);
});

test('14. Push de PR integrado não envia notificação duplicada', async () => {
  const originalFetch = globalThis.fetch;
  const originalExitCode = process.exitCode;
  let called = false;

  globalThis.fetch = async () => {
    called = true;
    return new Response('{}', { status: 200 });
  };
  process.exitCode = undefined;

  try {
    await handlePush({
      repository: { full_name: 'heitorgb/crm' },
      ref: 'refs/heads/main',
      after: 'b'.repeat(40),
      commits: [
        {
          id: 'b'.repeat(40),
          distinct: true,
          message: 'Merge pull request #42 from heitorgb/feat/pedidos',
        },
      ],
    });
  } finally {
    globalThis.fetch = originalFetch;
    process.exitCode = originalExitCode;
  }

  assert.equal(called, false);
});

test('15. Resumo da atualização é incluído sem duplicar categorias', () => {
  const uniqueSummary = 'Esta versão facilita a rotina da equipe.';
  const body = templateBody({
    orders: '- Lembretes automáticos para pedidos pendentes.',
  }).replace(
    'Descreva brevemente o objetivo desta atualização.',
    `${uniqueSummary} Lembretes automáticos para pedidos pendentes. Uma nova versão do CRM foi publicada com melhorias e correções.`,
  );

  const result = formatClientUpdate({ title: 'feat: pedidos', body });

  assert.equal(result.hasContent, true);
  const introIndex = result.message.indexOf(INTRO);
  const summaryIndex = result.message.indexOf(uniqueSummary);
  const categoryIndex = result.message.indexOf('📦 *Gestão de pedidos*');

  assert.ok(introIndex >= 0);
  assert.ok(summaryIndex > introIndex);
  assert.ok(categoryIndex > summaryIndex);
  assert.equal(
    (result.message.match(/Lembretes automáticos para pedidos pendentes/g) ?? []).length,
    1,
  );
  assert.equal(
    (result.message.match(/Uma nova versão do CRM foi publicada com melhorias e correções/g) ?? [])
      .length,
    1,
  );
  assert.doesNotMatch(result.message, /Descreva brevemente/);
});

test('16. Resumo preenchido sem categorias gera mensagem apenas com o resumo', () => {
  const body = templateBody().replace(
    'Descreva brevemente o objetivo desta atualização.',
    'Agora o CRM está mais rápido e organizado.',
  );

  const result = formatClientUpdate({ title: 'feat: desempenho', body });

  assert.equal(result.hasContent, true);
  assert.equal(result.sections.length, 0);
  assert.equal(
    result.message,
    [HEADLINE, INTRO, 'Agora o CRM está mais rápido e organizado.', FOOTER].join('\n\n'),
  );
});

test('17. Merge direto usa o novo formato e descarta conteúdo técnico', () => {
  const message = formatCommitTitlesUpdate([
    "Merge branch 'feature/pedidos' into main",
    'feat: adicionado lembrete de pedidos pendentes',
    'fix: corrige exibição das fotos dos contatos',
    'ci: atualiza pipeline',
    'chore: atualiza dependências',
    'refactor: reorganiza serviços',
    'Atualiza package-lock.json',
    'feat: adicionado lembrete de pedidos pendentes (#42)',
  ]);

  assert.ok(message);
  assert.ok(message.startsWith(`${HEADLINE}\n\n${INTRO}\n\n`));
  assert.match(
    message,
    /🛠️ \*Correções e melhorias\*\n• Adicionado lembrete de pedidos pendentes\n• Corrige exibição das fotos dos contatos/,
  );
  assert.doesNotMatch(
    message,
    /feat:|fix:|ci:|chore:|refactor:|pipeline|dependências|package-lock/i,
  );
  assert.doesNotMatch(message, /📌/);
  assert.equal(
    (message.match(/Adicionado lembrete de pedidos pendentes/g) ?? []).length,
    1,
  );
  assert.ok(message.endsWith(FOOTER));
});

test('18. Commits internos não geram itens para o cliente', () => {
  assert.equal(prepareCommitItem('ci: atualiza pipeline'), null);
  assert.equal(prepareCommitItem('chore: atualiza dependências'), null);
  assert.equal(prepareCommitItem('refactor: reorganiza serviços'), null);
  assert.equal(prepareCommitItem('Atualiza package-lock.json'), null);
  assert.equal(prepareCommitItem("Merge branch 'feature/x' into main"), null);
  assert.equal(prepareCommitItem('feat: adiciona filtro (#10)'), 'Adiciona filtro');
  assert.equal(
    prepareCommitItem('adicionado foto dos contatos'),
    'Adicionado foto dos contatos',
  );
  assert.equal(formatCommitTitlesUpdate(['ci: pipeline', 'chore: deps']), null);
});

test('19. Push de merge direto envia uma única notificação no novo formato', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.CRM_WEBHOOK_URL_GUSTAVO;
  const originalToken = process.env.CRM_WEBHOOK_TOKEN_GUSTAVO;
  const originalExitCode = process.exitCode;
  const calls = [];

  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('{}', { status: 200 });
  };
  process.env.CRM_WEBHOOK_URL_GUSTAVO = 'https://crm.example.test/webhooks/github';
  process.env.CRM_WEBHOOK_TOKEN_GUSTAVO = 'segredo-de-teste';
  process.exitCode = undefined;

  try {
    await handlePush({
      repository: { full_name: 'heitorgb/crm' },
      ref: 'refs/heads/main',
      after: 'd'.repeat(40),
      commits: [
        {
          id: 'd'.repeat(40),
          distinct: true,
          message: "Merge branch 'feature/pedidos' into main",
        },
        {
          id: 'e'.repeat(40),
          distinct: true,
          message: 'feat: adicionado lembrete de pedidos pendentes',
        },
        {
          id: 'f'.repeat(40),
          distinct: true,
          message: 'ci: atualiza pipeline',
        },
      ],
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) {
      delete process.env.CRM_WEBHOOK_URL_GUSTAVO;
    } else {
      process.env.CRM_WEBHOOK_URL_GUSTAVO = originalUrl;
    }
    if (originalToken === undefined) {
      delete process.env.CRM_WEBHOOK_TOKEN_GUSTAVO;
    } else {
      process.env.CRM_WEBHOOK_TOKEN_GUSTAVO = originalToken;
    }
    process.exitCode = originalExitCode;
  }

  assert.equal(calls.length, 1);
  const payload = JSON.parse(calls[0].init.body);
  assert.match(payload.message, /🛠️ \*Correções e melhorias\*\n• Adicionado lembrete/);
  assert.doesNotMatch(payload.message, /ci:|pipeline/);
  assert.equal(
    calls[0].init.headers['Idempotency-Key'],
    idempotencyKeyFor('heitorgb/crm', 'd'.repeat(40)),
  );
});

test('20. Idempotência real entre PR e push (merge commit, squash e rebase)', () => {
  const repository = 'heitorgb/crm';
  const strategies = [
    {
      name: 'merge commit',
      pullRequestSha: '1'.repeat(40),
      pushAfter: '1'.repeat(40),
      commits: [
        {
          id: '1'.repeat(40),
          distinct: true,
          message: 'Merge pull request #10 from heitorgb/feat/pedidos',
        },
      ],
    },
    {
      name: 'squash',
      pullRequestSha: '2'.repeat(40),
      pushAfter: '2'.repeat(40),
      commits: [
        {
          id: '2'.repeat(40),
          distinct: true,
          message: 'feat: pedidos (#10)',
        },
      ],
    },
    {
      name: 'rebase',
      pullRequestSha: '3'.repeat(40),
      pushAfter: '3'.repeat(40),
      commits: [
        { id: '3'.repeat(40), distinct: true, message: 'feat: pedidos' },
        { id: '4'.repeat(40), distinct: true, message: 'fix: fotos dos contatos' },
      ],
    },
  ];

  for (const strategy of strategies) {
    const pullRequestKey = idempotencyKeyFor(repository, strategy.pullRequestSha);
    const pushKey = idempotencyKeyFor(repository, strategy.pushAfter);
    assert.equal(pullRequestKey, pushKey, `${strategy.name}: chave idêntica`);

    const classified = classifyPushCommits(strategy.commits);
    assert.equal(
      classified.mergeSources.length,
      0,
      `${strategy.name}: push não deve notificar`,
    );
  }
});
