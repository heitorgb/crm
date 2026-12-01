import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMIT_RULES,
  validateCommitMessage,
  validateCommitRange,
} from './validate-commit-msg.mjs';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'validate-commit-msg.mjs');

const VALID_FUNCTIONAL = `feat(pedidos): adiciona lembrete automático de pedidos pendentes

Principais alterações:
- Cria rotina que identifica pedidos pendentes há mais de 24 horas.
- Permite selecionar quais contatos recebem o lembrete.

Módulos afetados: backend/pedidos, frontend/pedidos
Impacto: a equipe passa a ser lembrada automaticamente sobre pedidos não enviados.`;

function errorsOf(message) {
  return validateCommitMessage(message).errors.join('\n');
}

test('aceita commit funcional completo com corpo, módulos e impacto', () => {
  const result = validateCommitMessage(VALID_FUNCTIONAL);

  assert.equal(result.ok, true);
  assert.equal(result.type, 'feat');
  assert.equal(result.scope, 'pedidos');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
});

test('aceita tipos permitidos com escopo e descrição objetiva', () => {
  for (const type of [
    'feat',
    'fix',
    'refactor',
    'perf',
    'docs',
    'test',
    'chore',
    'ci',
    'style',
  ]) {
    const body = `Principais alterações:
- Ajusta o comportamento do módulo de exemplo.

Módulos afetados: backend/exemplo
Impacto: mantém o comportamento esperado do módulo.`;
    const message = ['feat', 'fix', 'refactor', 'perf'].includes(type)
      ? `${type}(exemplo): descreve alteração objetiva do módulo\n\n${body}`
      : `${type}(exemplo): descreve alteração objetiva do módulo`;
    const result = validateCommitMessage(message);
    assert.equal(result.ok, true, `${type}: ${result.errors.join('; ')}`);
    assert.equal(result.type, type);
  }
});

test('permite commits simples de documentação e manutenção sem corpo', () => {
  assert.equal(
    validateCommitMessage('docs(contribuicao): documenta o padrão de commits e Pull Requests').ok,
    true,
  );
  assert.equal(
    validateCommitMessage('chore(dependencias): atualiza versão do Prisma').ok,
    true,
  );
  assert.equal(
    validateCommitMessage('ci(notificacoes): valida mensagens de commit nos Pull Requests').ok,
    true,
  );
});

test('rejeita título sem o formato tipo(escopo): descrição', () => {
  const message = errorsOf('update');
  assert.match(message, /Título inválido/);
  assert.match(message, /tipo\(escopo\): descrição/);
});

test('rejeita tipo inválido', () => {
  assert.match(errorsOf('update(api): corrige retorno do endpoint'), /Tipo "update" inválido/);
});

test('rejeita tipo escrito com letras maiúsculas', () => {
  assert.match(
    errorsOf('Feat(api): adiciona novo endpoint de pedidos'),
    /tipo deve ser escrito em minúsculas/,
  );
});

test('exige escopo no título', () => {
  assert.match(errorsOf('fix: corrige o retorno do endpoint'), /Informe o escopo/);
});

test('rejeita escopo vazio, com maiúsculas ou caracteres inválidos', () => {
  assert.match(errorsOf('fix( ): corrige retorno do endpoint'), /escopo não pode ficar vazio/);
  assert.match(errorsOf('fix(WhatsApp): corrige retorno do endpoint'), /Escopo inválido/);
  assert.match(errorsOf('fix(api_v2): corrige retorno do endpoint'), /Escopo inválido/);
});

test('rejeita descrição genérica em português e inglês', () => {
  for (const [title, expected] of [
    ['feat(api): update', /genérica/],
    ['feat(api): changes', /genérica/],
    ['feat(api): ajustes', /genérica/],
    ['feat(api): correções gerais', /genérica/],
    ['feat(api): melhorias', /genérica/],
    ['fix(api): bug fixes', /genérica/],
    ['fix(api): corrige bug', /genérica/],
    ['chore(api): vários ajustes', /genérica/],
  ]) {
    assert.match(errorsOf(title), expected, title);
  }
});

test('rejeita descrição vazia, curta ou com pontuação final', () => {
  assert.match(errorsOf('feat(api): '), /descrição não pode ficar vazia/);
  assert.match(errorsOf('feat(api): add'), /pelo menos 8 caracteres/);
  assert.match(
    errorsOf('feat(api): adiciona endpoint de pedidos.'),
    /não deve terminar com pontuação/,
  );
});

test('rejeita título acima do limite máximo', () => {
  const title = `feat(api): ${'a'.repeat(COMMIT_RULES.maxTitleLength)}`;
  assert.match(errorsOf(title), /máximo é 100/);
});

test('avisa quando o título passa do tamanho recomendado', () => {
  const title = `docs(contribuicao): ${'a'.repeat(70)}`;
  const result = validateCommitMessage(title);
  assert.equal(result.ok, true);
  assert.match(result.warnings.join('\n'), /recomendado é até 72/);
});

test('exige corpo para commits de alteração funcional', () => {
  assert.match(
    errorsOf('feat(pedidos): adiciona lembrete automático de pedidos pendentes'),
    /exigem um corpo/,
  );
  assert.match(
    errorsOf('fix(whatsapp): corrige exibição da foto do contato no pedido'),
    /exigem um corpo/,
  );
  assert.match(
    errorsOf('refactor(permissoes): extrai validação de módulos para o service'),
    /exigem um corpo/,
  );
  assert.match(
    errorsOf('perf(contatos): reduz consultas ao carregar a lista'),
    /exigem um corpo/,
  );
});

test('rejeita corpo curto demais', () => {
  assert.match(
    errorsOf('feat(pedidos): adiciona lembrete automático de pedidos pendentes\n\nok'),
    /corpo é curto demais/,
  );
});

test('rejeita corpo que apenas repete o título', () => {
  const title = 'feat(pedidos): adiciona lembrete automático de pedidos pendentes';
  assert.match(errorsOf(`${title}\n\n${title}`), /corpo deve complementar o título/);
});

test('avisa quando o corpo não informa módulos ou impacto', () => {
  const message = `feat(pedidos): adiciona lembrete automático de pedidos pendentes

Principais alterações:
- Cria rotina que identifica pedidos pendentes há mais de 24 horas.`;
  const result = validateCommitMessage(message);

  assert.equal(result.ok, true);
  assert.match(result.warnings.join('\n'), /módulos afetados/);
  assert.match(result.warnings.join('\n'), /impacto funcional/);
});

test('aceita body com módulo e impacto mesmo sem acentos', () => {
  const message = `fix(whatsapp): corrige exibição da foto do contato no pedido

Principais alterações:
- Corrige o vínculo da foto ao abrir o pedido.

Modulos afetados: backend/whatsapp, frontend/atendimento
Impacto: a foto correta passa a aparecer no pedido.`;
  const result = validateCommitMessage(message);

  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, []);
});

test('ignora commits automáticos de merge e revert', () => {
  assert.equal(validateCommitMessage("Merge branch 'main' into desenvolvimento").skipped, true);
  assert.equal(validateCommitMessage('Merge pull request #109 from heitor/feat/x').skipped, true);
  assert.equal(validateCommitMessage('Revert "feat(api): adiciona endpoint"').skipped, true);
  assert.equal(validateCommitMessage('Initial commit').skipped, true);
});

test('normaliza CRLF e remove comentários do arquivo de commit', () => {
  const message =
    'docs(contribuicao): documenta o padrão de commits\r\n\r\n# Please enter the commit message\r\n# On branch main\r\n';
  const result = validateCommitMessage(message, { stripComments: true });

  assert.equal(result.ok, true);
  assert.equal(result.title, 'docs(contribuicao): documenta o padrão de commits');
});

test('avisa sobre possível informação sensível', () => {
  const result = validateCommitMessage(
    'docs(seguranca): documenta configuração de acesso\n\nToken: abcdef123456',
  );

  assert.equal(result.ok, true);
  assert.match(result.warnings.join('\n'), /informação sensível/);
});

test('rejeita chave privada no commit', () => {
  const result = validateCommitMessage(
    'chore(seguranca): atualiza arquivo de exemplo\n\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
  );

  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /chave privada/);
});

test('modo strict transforma avisos em erro', () => {
  const message = `feat(pedidos): adiciona lembrete automático de pedidos pendentes

Principais alterações:
- Cria rotina que identifica pedidos pendentes há mais de 24 horas.`;
  const result = validateCommitMessage(message, { strict: true });

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.length > 0);
});

function createRepository() {
  const directory = mkdtempSync(join(tmpdir(), 'orderup-commit-msg-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Teste', '-c', 'user.email=teste@example.com', ...args], {
      cwd: directory,
      encoding: 'utf8',
    });

  git('init', '-q');
  return { directory, git };
}

test('valida intervalo de commits e reporta apenas os inválidos', () => {
  const { directory, git } = createRepository();

  try {
    git('commit', '--allow-empty', '-q', '-m', 'docs(contribuicao): cria guia de contribuição');
    const validSha = git('rev-parse', 'HEAD').trim();
    git(
      'commit',
      '--allow-empty',
      '-q',
      '-m',
      'feat(pedidos): adiciona lembrete automático de pedidos pendentes',
      '-m',
      'Principais alterações:\n- Cria rotina de lembrete.\n\nMódulos afetados: backend/pedidos\nImpacto: lembretes automáticos.',
    );
    git('commit', '--allow-empty', '-q', '-m', 'update');
    const invalidSha = git('rev-parse', 'HEAD').trim();

    const validRange = validateCommitRange(`${validSha}..HEAD~1`, { cwd: directory });
    assert.equal(validRange.length, 1);
    assert.equal(validRange[0].ok, true);

    const allRange = validateCommitRange(`${validSha}..${invalidSha}`, { cwd: directory });
    assert.equal(allRange.length, 2);
    assert.equal(allRange.filter((result) => result.ok).length, 1);
    assert.equal(allRange.filter((result) => !result.ok).length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI retorna sucesso para mensagem válida e erro para inválida', () => {
  const valid = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--message', 'docs(contribuicao): documenta o padrão de commits'],
    { encoding: 'utf8' },
  );
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /✅/);

  const invalid = spawnSync(process.execPath, [SCRIPT_PATH, '--message', 'update'], {
    encoding: 'utf8',
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Título inválido/);
});

test('CLI valida arquivo de commit e ignora comentários do git', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orderup-commit-file-'));
  const file = join(directory, 'COMMIT_EDITMSG');

  try {
    writeFileSync(
      file,
      'docs(ci): documenta o fluxo de validação de commits\n\n# Please enter the commit message\n',
    );
    const valid = spawnSync(process.execPath, [SCRIPT_PATH, '--file', file], {
      encoding: 'utf8',
    });
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /✅/);

    writeFileSync(file, 'feat(api): changes\n');
    const invalid = spawnSync(process.execPath, [SCRIPT_PATH, '--file', file], {
      encoding: 'utf8',
    });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /genérica/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI retorna erro de uso quando nenhuma opção é informada', () => {
  const result = spawnSync(process.execPath, [SCRIPT_PATH], { encoding: 'utf8' });

  assert.equal(result.status, 2);
  assert.match(result.stdout, /Uso: node/);
});
