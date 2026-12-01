# Contribuindo com o OrderUp CRM

Este documento define o padrão oficial de contribuição do CRM: fluxo de trabalho, mensagens de
commit, corpo técnico e descrição de Pull Request. As regras de arquitetura, segurança e
multi-tenancy continuam em [AGENTS.md](./AGENTS.md); em caso de conflito, pare e peça
esclarecimento.

Sumário:

- [Fluxo de contribuição](#fluxo-de-contribuição)
- [Mensagem de commit](#mensagem-de-commit)
- [Corpo do commit](#corpo-do-commit)
- [Tipos permitidos](#tipos-permitidos)
- [Escopos](#escopos)
- [Exemplos aprovados](#exemplos-aprovados)
- [Exemplos rejeitados](#exemplos-rejeitados)
- [Commits pequenos e coesos](#commits-pequenos-e-coesos)
- [Alterações funcionais × internas](#alterações-funcionais--internas)
- [Validação local e no CI](#validação-local-e-no-ci)
- [Pull Request e comunicação ao cliente](#pull-request-e-comunicação-ao-cliente)
- [Segurança e veracidade](#segurança-e-veracidade)
- [Checklist antes de abrir o Pull Request](#checklist-antes-de-abrir-o-pull-request)

## Fluxo de contribuição

1. Leia [AGENTS.md](./AGENTS.md) e a documentação do módulo em `docs/`.
2. Crie uma branch a partir da branch de integração (`desenvolvimento`), com nome descritivo:
   `feat/lembretes-pedidos`, `fix/fotos-contatos` ou `docs/padrao-contribuicao`.
3. Analise o código existente antes de alterar. Não edite arquivos às cegas.
4. Faça commits pequenos, coesos e com o padrão descrito abaixo.
5. Execute as validações reais do projeto (`lint`, `typecheck`, testes e build) conforme o módulo
   alterado. Não afirme que algo passou sem ter executado.
6. Abra o Pull Request preenchendo o template e descrevendo as novidades para o cliente.
7. Não faça merge, deploy ou publicação sem autorização explícita.

## Mensagem de commit

Formato obrigatório do título:

```text
tipo(escopo): descrição objetiva
```

Regras do título:

- O tipo deve ser um dos [tipos permitidos](#tipos-permitidos), em minúsculas.
- O escopo é obrigatório, em minúsculas, com letras, números e hífen.
- A descrição deve dizer o que mudou, sem ser genérica e sem terminar com ponto.
- Use até 72 caracteres no total (o limite máximo aceito é 100).
- Não use mensagens como `update`, `fix`, `changes`, `ajustes`, `melhorias` ou `correções gerais`.
- Não use `Merge ...` ou `Revert "..."` manualmente; esses commits são gerados pelo Git e ignorados
  pela validação.

O título é documentação técnica. Ele não é a mensagem comercial enviada ao cliente.

## Corpo do commit

Sempre que a alteração tiver conteúdo relevante, inclua um corpo separado do título por uma linha
em branco:

```text
tipo(escopo): descrição objetiva

Principais alterações:
- Funcionalidades adicionadas ou correções realizadas.
- Decisões não óbvias, quando existirem.

Módulos afetados: backend/pedidos, frontend/pedidos

Impacto: consequência funcional da alteração.
```

Regras do corpo:

- **Obrigatório** para `feat`, `fix`, `refactor` e `perf`.
- **Recomendado** para os demais tipos; commits simples de `docs`, `test`, `chore`, `ci` e `style`
  podem ter apenas o título.
- Deve complementar o título, nunca repeti-lo.
- Deve informar os módulos afetados (backend, frontend, mobile, CI etc.).
- Deve explicar o impacto funcional quando aplicável.
- Para uma alteração exclusivamente interna, explique o motivo técnico e use
  `Impacto: nenhum impacto visível ao cliente`, se for o caso.
- Uma correção simples de CI ou manutenção pode usar `ci(escopo): ...` ou `chore(escopo): ...` e
  dispensar o corpo. Use `fix` quando a correção for funcional e precisar de contexto.

O validador exige corpo para os tipos funcionais e avisa quando `Módulos afetados:` ou `Impacto:`
não aparecem. A ausência de módulos ou impacto não altera o código nem substitui a revisão humana.

## Tipos permitidos

| Tipo       | Uso                                                        |
| ---------- | ---------------------------------------------------------- |
| `feat`     | Nova funcionalidade ou comportamento novo.                  |
| `fix`      | Correção de problema.                                      |
| `refactor` | Refatoração sem alterar comportamento esperado.            |
| `perf`     | Melhoria de desempenho.                                    |
| `docs`     | Documentação.                                              |
| `test`     | Testes.                                                    |
| `chore`    | Manutenção, dependências, configuração e tarefas internas. |
| `ci`       | Automações, pipelines e workflows.                         |
| `style`    | Formatação sem mudança de comportamento.                   |

## Escopos

O escopo identifica a área de negócio ou o módulo principal, não cada pasta alterada. Prefira um
escopo curto e estável:

- domínios: `pedidos`, `contatos`, `atendimento`, `whatsapp`, `permissoes`, `lojas`, `webhooks`,
  `notificacoes`, `ia`;
- camadas/áreas: `backend`, `frontend`, `mobile`, `banco`, `deploy`, `ci`, `docs`, `dependencias`;
- ferramentas: `prisma`, `evolution`, `docker`, `github-actions`.

Se a alteração cruzar backend e frontend, use o escopo do domínio (`pedidos`, `contatos`) e liste
os módulos afetados no corpo. Não use escopos vagos como `geral`, `projeto` ou `varios`.

## Exemplos aprovados

Funcionalidade com corpo completo:

```text
feat(contatos): vincula contatos às lojas

Principais alterações:
- Adiciona o vínculo entre contato e loja no cadastro.
- Permite filtrar contatos pelas lojas do tenant.

Módulos afetados: backend/contatos, frontend/contatos

Impacto: a equipe passa a localizar contatos pela loja em que atuam.
```

Correção com corpo completo:

```text
fix(whatsapp): corrige exibição da foto do contato no pedido

Principais alterações:
- Ajusta o carregamento da foto ao vincular o contato ao pedido.
- Mantém a busca do contato com a imagem correta.

Módulos afetados: frontend/atendimento, frontend/pedidos

Impacto: evita erros de identificação visual ao vincular contatos.
```

Refatoração interna:

```text
refactor(permissoes): extrai validação de módulos para o service

Principais alterações:
- Move a validação de acesso do controller para o service.
- Mantém o mesmo contrato da API.

Módulos afetados: backend/permissoes

Impacto: nenhum impacto visível ao cliente.
```

Documentação e manutenção simples:

```text
docs(contribuicao): documenta o padrão de commits e Pull Requests
```

```text
chore(dependencias): atualiza versão do Prisma para 7.1
```

CI com corpo:

```text
ci(notificacoes): valida mensagens de commit em Pull Requests

Principais alterações:
- Adiciona validador sem dependências externas.
- Executa a validação apenas nos commits adicionados pelo PR.

Módulos afetados: .github/workflows, .github/scripts

Impacto: mensagens fora do padrão são barradas antes do merge.
```

## Exemplos rejeitados

| Mensagem                                              | Motivo                                                   |
| ----------------------------------------------------- | -------------------------------------------------------- |
| `update`                                              | Sem tipo, escopo e descrição objetiva.                   |
| `fix`                                                 | Sem escopo e sem descrição.                              |
| `feat: ajustes`                                       | Sem escopo e com descrição genérica.                     |
| `feat(pedidos): changes`                              | Descrição genérica em inglês.                            |
| `feat(pedidos): correções gerais`                     | Descrição genérica.                                      |
| `fix(api): corrige bug`                               | Descrição genérica e ausência de corpo.                  |
| `feat(Pedidos): adiciona lembrete`                    | Escopo com letra maiúscula.                              |
| `melhorias(geral): ajustes`                           | Tipo inválido e descrição genérica.                      |
| `feat(pedidos): adiciona lembrete` (sem corpo)        | Tipo funcional exige corpo.                              |
| `feat(pedidos): adiciona lembrete.`                   | Descrição não deve terminar com pontuação.              |

## Commits pequenos e coesos

- Um commit deve representar uma única intenção: uma funcionalidade, uma correção ou uma
  manutenção.
- Separe formatação de comportamento: não misture `style` com `feat` ou `fix`.
- Separe atualização de dependências, migration de banco e mudança de regra de negócio quando forem
  decisões independentes.
- Se a alteração crescer demais, divida em commits que possam ser entendidos e revertidos
  isoladamente.
- Inclua testes no mesmo commit da funcionalidade quando eles forem parte da mesma entrega. Testes
  de correção independentes podem usar `test`.
- Evite commits "WIP" ou mensagens temporárias no histórico da branch de integração. Use
  `git commit --fixup`/`rebase` antes de abrir o PR, se necessário.

## Alterações funcionais × internas

Classifique mentalmente cada alteração antes de commitar:

- **Funcional:** muda o que o cliente vê ou faz. Normalmente `feat`, `fix` e `perf`. Exige corpo,
  impacto e uma novidade correspondente no Pull Request.
- **Interna:** não muda o comportamento visível. Normalmente `refactor`, `chore`, `ci`, `test`,
  `style` e parte de `docs`. Também pode exigir corpo, mas **não** deve ser anunciada como novidade
  ao cliente.

Não misture alteração funcional e interna no mesmo commit quando isso impedir separar o que chega
ao cliente do que é manutenção. Se a mudança tocar as duas dimensões, prefira commits separados.

## Validação local e no CI

O validador fica em `.github/scripts/validate-commit-msg.mjs`, usa apenas Node.js e não depende de
pacotes externos.

Valide a última mensagem antes de finalizar o commit:

```bash
node .github/scripts/validate-commit-msg.mjs --file .git/COMMIT_EDITMSG
```

Valide uma mensagem diretamente:

```bash
node .github/scripts/validate-commit-msg.mjs \
  --message "docs(contribuicao): documenta o padrão de commits e Pull Requests"
```

Valide todos os commits que a sua branch adiciona:

```bash
node .github/scripts/validate-commit-msg.mjs --range origin/desenvolvimento..HEAD
```

Trate avisos como erros, quando quiser o rigor máximo:

```bash
node .github/scripts/validate-commit-msg.mjs --range origin/desenvolvimento..HEAD --strict
```

Execute os testes do validador:

```bash
node --test .github/scripts/validate-commit-msg.test.mjs
```

No GitHub Actions, `.github/workflows/commit-messages.yml` roda os testes e valida apenas os commits
adicionados pelo Pull Request (`base..head`). Commits históricos da `main` não são bloqueados.

## Pull Request e comunicação ao cliente

A descrição do Pull Request é a **comunicação comercial** enviada ao cliente quando a alteração
chega à `main`. Ela é diferente da mensagem de commit:

| Canal                     | Objetivo                                               |
| ------------------------- | ------------------------------------------------------ |
| Mensagem de commit        | Documentação técnica para quem mantém o código.        |
| Descrição do Pull Request | Novidades e benefícios compreensíveis para o cliente.  |

Regras obrigatórias:

- Preencha `.github/PULL_REQUEST_TEMPLATE.md`.
- Organize as novidades por módulo, nas categorias do template (permissões, atendimento e WhatsApp,
  pedidos, integrações, experiência, correções).
- Escreva uma linha por novidade, começando com `-`, em linguagem não técnica.
- **Não copie títulos de commit** para as categorias do cliente. Traduza a alteração técnica em
  benefício: em vez de `refactor(permissoes): extrai validação`, escreva
  `- Maior controle sobre quais módulos cada usuário pode acessar`.
- Coloque refatorações, migrations, dependências, testes e CI em **Alterações internas**. Essa seção
  é ignorada e nunca chega ao cliente.
- Não inclua informações internas, nomes de arquivos, hashes, detalhes de infraestrutura ou
  credenciais na comunicação ao cliente.
- Se o PR não tiver novidade visível, deixe as categorias do cliente vazias e registre o trabalho em
  Alterações internas.

O workflow `.github/workflows/notify-client-update.yml` usa a descrição do PR para montar a
notificação. O modelo de commit não é reaproveitado automaticamente nessa comunicação.

## Segurança e veracidade

- Nunca inclua senhas, tokens, chaves de API, `.env`, dumps de banco ou dados pessoais em commits,
  mensagens ou Pull Requests.
- O validador emite aviso para padrões de credenciais e erro para chaves privadas, mas a revisão
  humana continua obrigatória.
- Não afirme que lint, typecheck, testes ou build passaram sem executar os comandos e conferir o
  resultado.
- Não adicione dependências npm sem justificativa. Prefira recursos da biblioteca padrão do Node.
- Não altere regras de negócio, arquitetura ou multi-tenancy fora do escopo do PR.

## Checklist antes de abrir o Pull Request

- [ ] Li `AGENTS.md` e a documentação do módulo alterado.
- [ ] Analisei o código existente e mantive os padrões do projeto.
- [ ] A alteração está limitada ao escopo solicitado.
- [ ] Os commits seguem `tipo(escopo): descrição objetiva`.
- [ ] Commits funcionais têm corpo com alterações, módulos afetados e impacto.
- [ ] Não há mensagens genéricas nem commits misturando assuntos independentes.
- [ ] Executei as validações reais do projeto e registrei o resultado.
- [ ] Não incluí secrets, credenciais ou dados sensíveis.
- [ ] Preenchi o template do PR com as novidades por módulo.
- [ ] Alterações internas estão separadas das novidades destinadas ao cliente.
- [ ] Não fiz merge, deploy ou publicação sem autorização.
