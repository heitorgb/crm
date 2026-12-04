# Módulos por organização — OrderUp CRM

> Status: **Implementado**. Gestão centralizada da disponibilidade de módulos por organização
> (`Tenant`), exclusiva do administrador da plataforma ERP.

## Objetivo

Permitir que o administrador da plataforma habilite ou desabilite módulos para cada organização,
sem afetar as demais. Exemplo: desativar a **Régua de Cobrança** da Empresa A; a funcionalidade
deixa de aparecer e de operar na Empresa A, mas continua funcionando nas Empresas B e C.

A disponibilidade do módulo é **ortogonal** às permissões por papel (`Role`) e ao status de
assinatura comercial. Ela não concede nem remove autorização: apenas controla se o módulo está
ligado para a organização. Os guards de autenticação/autorização permanecem intactos.

## Modelagem

### `Module` (catálogo)

| Campo          | Descrição                                                        |
| -------------- | ---------------------------------------------------------------- |
| `key`          | identificador estável, independente do nome exibido (`unique`)   |
| `name`         | nome exibido na interface                                        |
| `description`  | texto auxiliar                                                   |
| `category`     | agrupamento visual (ex.: `Financeiro`)                           |
| `icon`         | nome de ícone (metadado de UI)                                   |
| `sortOrder`    | ordenação na interface                                           |
| `controllable` | se `false`, o módulo é sempre ativo e não pode ser controlado    |

### `TenantModule` (associação)

`tenantId` + `moduleId` (`UNIQUE (tenant_id, module_id)`), `enabled` (`boolean`), timestamps,
índices em `(tenant_id, enabled)` e `(module_id)`. FKs com `ON DELETE CASCADE` para `Tenant`/`Module`.

### Semântica

- **Ausência de linha `TenantModule` = módulo habilitado.** Organizações sem configuração explícita
  mantêm o comportamento anterior; a migration não desativa nada.
- Um módulo só fica desabilitado se houver uma linha explícita com `enabled = false`.
- `controllable = false` força ativo (defesa para módulos internos).

### Auditoria

Cada habilitação/desabilitação grava uma linha em `admin_audit_logs`
(`actorUserId`, `tenantId`, `action` = `MODULE_ENABLED`/`MODULE_DISABLED`, `entity = module`,
`entityId = key`, `metadata`). A tabela é isolada e não afeta dados de negócio.

## Catálogo inicial (seed da migration)

| key                  | nome               | categoria  |
| -------------------- | ------------------ | ---------- |
| `attendance`         | Atendimento        | CRM        |
| `contacts`           | Contatos           | CRM        |
| `crm`                | CRM                | CRM        |
| `billing.charges`    | Cobranças          | Financeiro |
| `billing.collection` | Régua de Cobrança  | Financeiro |
| `webhooks`           | Webhooks           | Integrações |
| `deliveries`         | Entregas           | Operação   |

`billing.charges` e `billing.collection` são módulos **independentes**: é possível desativar a
Régua de Cobrança sem desativar o restante do Financeiro.

## Backend

Módulo NestJS `src/modules/modules/`:

- `ModulesService` — catálogo, estado por tenant, `isEnabled(tenantId, key)`, `listEnabledKeys` e
  `setModuleEnabledForTenant` (upsert + auditoria).
- `ModuleEnabledGuard` (global, `APP_GUARD`) — lê o metadado `@RequireModule('<key>')` do handler/
  controller e bloqueia com `403 MODULE_DISABLED` quando desabilitado. Usa o tenant do
  `TenantContext` (token verificado + membership), nunca do cliente.
- `ModulesController` — `GET /api/modules/enabled` (módulos habilitados da organização autenticada).

### Endpoints

| Método | Rota                                                | Acesso                      |
| ------ | --------------------------------------------------- | --------------------------- |
| GET    | `/api/modules/enabled`                              | autenticado                 |
| GET    | `/api/admin/modules`                                | administrador da plataforma |
| GET    | `/api/admin/tenants/:id/modules`                    | administrador da plataforma |
| PATCH  | `/api/admin/tenants/:id/modules/:moduleKey`         | administrador da plataforma |

`PATCH` recebe `{ "enabled": boolean }`. O administrador é identificado pelo mecanismo vigente
(`PlatformAdminGuard` + allowlist `PLATFORM_ADMIN_EMAILS`), reutilizado sem atalhos.

### Proteção de operações (não apenas da UI)

- `conversations`, `quick-replies` (respostas rápidas) e `scheduled-messages` → `attendance`.
- `contacts` e `customers` → `contacts`.
- `leads` (oportunidades/pipelines) e `tags` (etiquetas) → `crm`.
- `billing` (cobranças/recorrências) → `billing.charges`.
- `billing` (settings, lembretes, envio manual) → `billing.collection`.
- `integrations/webhooks` (cadastro, consulta, histórico e execução externa) → `webhooks`.
- `store-orders` (lojas, pedidos, status e recepção de aprovações) → `deliveries`.
  A recepção pública valida a credencial da loja antes de consultar a disponibilidade do módulo.
  Se desabilitado, retorna `MODULE_DISABLED`; o sistema de pedidos mantém o evento na fila
  para nova tentativa quando a organização reativar Entregas.
- Jobs automáticos revalidam o módulo por tenant:
  - `BillingRemindersService.runScan/generateReminders/dispatch/processReminder` e
    `sendManual` checam `billing.collection`.
  - `BillingRecurrencesService.generateDue` checa `billing.charges`.
  - Um módulo desabilitado não gera novos lembretes nem envia; lembretes `PENDING` permanecem e
    voltam a fluir na reativação (sem reconstrução de dados).

Endpoints de saúde, autenticação e administração nunca são bloqueados.

## Frontend

- `GET /api/modules/enabled` alimenta a montagem do menu (`visibleNavigation`) e o guard de rotas
  (`ModuleRoute`). O frontend **não** usa lista fixa como fonte de verdade.
- Rotas de módulos desativados redirecionam para `/indisponivel`.
- A navegação administrativa (`/admin/*`) permanece disponível e é protegida por
  `PlatformAdminRoute` (espelho do `PlatformAdminGuard`).
- Em Administração → Organizações → organização → aba **Módulos**, o administrador da plataforma
  vê o catálogo, o estado de cada módulo e ativa/desativa com confirmação e feedback.
- Na tela de Cobranças, os controles da Régua de Cobrança (configuração, envio manual e histórico)
  são ocultados quando `billing.collection` está desabilitado.

## Módulos por usuário (implementado)

Em **Configurações → Equipe → Editar acesso**, um `OWNER` ou `ADMIN` escolhe os módulos que cada
membro `USER` da organização pode abrir e usar.

- **Todos os módulos habilitados na organização** herda o acesso da empresa, inclusive módulos
  habilitados no futuro. É o padrão dos membros novos. `OWNER` e `ADMIN` sempre herdam esse acesso.
- **Apenas os módulos selecionados** libera os módulos marcados que estiverem habilitados na
  empresa. Com a seleção vazia, o membro fica sem acesso aos módulos controláveis. A lista é
  preservada quando a empresa desativa temporariamente um módulo. Módulos internos
  (`controllable = false`) seguem disponíveis.
- `ModuleEnabledGuard` checa primeiro a organização (`403 MODULE_DISABLED`) e depois o membro
  (`403 MODULE_FORBIDDEN`). `GET /api/modules/enabled` devolve só os módulos que o membro pode usar,
  então menu e `ModuleRoute` seguem a mesma regra.
- `GET /api/modules/grantable` lista os módulos controláveis habilitados na organização para
  administradores. `PATCH /api/members/:id` aceita `moduleAccessRestricted` e `moduleKeys`.
  Para clientes que enviam só `moduleKeys`, uma lista vazia restaura a herança e uma lista com
  itens restringe o acesso. `GET /api/members` devolve o modo e a lista de cada membro.
- Ao entrar pelo login, o usuário abre Atendimento se tiver acesso. Sem Atendimento, a entrada
  abre o primeiro módulo disponível no menu ou Meu perfil se nenhum módulo tiver página própria.
- Sem `attendance`, o membro não entra nas salas realtime de conversa nem recebe push de mensagens;
  sem `deliveries`, não recebe lembretes de separação. Ao mudar módulos ou lojas, o usuário recebe
  `member.access-updated` e o frontend recarrega os dados.
- **Atenção à ordem dos guards globais:** `APP_GUARD` roda na ordem de registro dos módulos. Um
  módulo que importe `ModulesModule` precisa vir depois de `AuthModule` em `app.module.ts`, senão o
  guard de módulos roda sem contexto de tenant e responde 401.
- O formulário de pedido manual usa Entregas para gravar o pedido e Contatos para escolher o cliente.
- No mesmo diálogo, **Visualizar entregas da Uber** começa marcada. Ao desmarcá-la, o
  usuário vê apenas entregas próprias nas lojas a que tem acesso. A regra vale para a
  listagem, contadores, histórico, acesso direto e lembretes de separação no app.
  A API de membros expõe a opção como `canViewUberDeliveries`.

## Acesso às configurações administrativas

Somente `OWNER` e `ADMIN` acessam **Configurações → Equipe**, **Configurações → WhatsApp** e **Configurações → IA**.
O menu e as abas seguem essa regra, inclusive no celular. Links diretos de membros `USER`
abrem a seção Organização. A API exige esses papéis para consultar a equipe (`GET /api/members`)
e para listar instâncias, consultar quota ou abrir uma instância (`GET /api/whatsapp/instances`,
`GET /api/whatsapp/instances/quota`, `GET /api/whatsapp/instances/:id`). As operações de
cadastro, edição, conexão e exclusão também exigem administrador.

Os seletores de responsável do CRM consultam `GET /api/members/options`, protegido pelo módulo
CRM, que devolve somente identificador e nome de membros ativos da organização. Os seletores de
canal consultam `GET /api/whatsapp/instances/channels`, com o escopo de lojas do usuário e os
campos operacionais de nome, telefone, conexão e progresso de sincronização. O atendimento usa
esses dados para escolher um canal e acompanhar a importação das conversas.

## Cache e consistência

Não há camada de cache de permissões/navegação no backend: a leitura é sempre do PostgreSQL. No
frontend, o TanStack Query usa chave por empresa e usuário (`['modules','enabled',tenantId,userId]`).
O `ModuleEnabledGuard` aplica a alteração às sessões abertas na próxima chamada à API. O evento
`member.access-updated` atualiza o menu após mudanças no acesso individual.

## Migrations

`20261017090000_modules` cria `modules`, `tenant_modules` e `admin_audit_logs` e insere o catálogo
de forma idempotente (`ON CONFLICT (key) DO NOTHING`). Nenhum dado de negócio é alterado e nenhuma
funcionalidade é desativada. Aplicar com `npm run prisma:deploy` (ou `npm run prisma:migrate` em dev).

`20261105110000_deliveries_module` adiciona Entregas ao catálogo. O módulo começa habilitado
para organizações sem configuração explícita e pode ser desativado no painel da plataforma.

`20261121120000_tenant_user_module_access` cria `tenant_user_modules`.
`20261129120000_explicit_member_module_access` adiciona o modo de acesso ao vínculo e marca como
restritos os membros que já tinham módulos selecionados.
