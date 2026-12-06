# Pedidos das lojas — fluxo operacional

> Status: base de dados, recepção de pedidos aprovados, tela de Entregas e confirmação automática
> implementadas. Acesso por loja é descrito em [multi-tenancy](./multi-tenancy.md#acesso-por-loja-dentro-do-tenant-implementado).
> A sincronização de quantidades e exclusão está disponível para pedidos integrados.

Entregas é controlado pelo módulo `deliveries` da organização. Ao desabilitá-lo,
o menu, a tela e as operações da API ficam indisponíveis. O sistema de pedidos
preserva aprovações pendentes na fila local e volta a tentar após a reativação.

## Responsabilidades

Cada loja opera seu próprio sistema de pedidos e banco de dados. O pedido nasce na loja;
itens, valores, estoque e aprovação comercial continuam sob responsabilidade dela. O CRM
centraliza o andamento operacional após a aprovação. Não há acesso direto entre bancos.

Quando o sistema da loja aprova um pedido, ele comunica o fato ao CRM. O CRM cria
um `StoreOrder` em `SEPARANDO`, identificado por `(storeId, externalOrderId)`.
Repetir o mesmo evento não cria outro pedido nem altera seu status. Pedido ainda
pendente de aprovação na loja não aparece no fluxo operacional do CRM.

O CRM registra as mudanças operacionais em `StoreOrderStatusChange`. A loja aplica
as mudanças comerciais de quantidade e exclusão, com suas regras de estoque.

## Dados desta etapa

- `Store` pertence a um tenant e tem `externalCode` único dentro dele. O código identifica
  qual integração de loja enviou o pedido. `deliveryConfirmationMode` começa em `AUTOMATIC`.
- `StoreOrder` pertence ao mesmo tenant da loja; `externalOrderId` é único por loja.
  `contactId` é opcional e, quando informado, deve apontar para um contato do mesmo tenant.
  `customerName`, `orderText`, `items` e `totalAmount` são uma cópia dos dados recebidos
  da loja para a operação de separação. A loja continua sendo a origem dos itens e preços.
- `StoreOrderStatusChange` registra status anterior, novo status, origem e, em mudanças
  humanas, o `membershipId` do autor. A aplicação deverá validar a membership ativa.
- As relações compostas `(tenantId, id)` impedem que um pedido seja ligado a uma loja ou
  contato de outro tenant.

## Status operacional

`SEPARANDO → SEPARADO → EM_ROTA → ENTREGUE` é o caminho normal de um pedido aprovado.
Um pedido em `PENDENTE_SEPARACAO` pode seguir para `SEPARANDO`.
`OBSERVACAO` representa uma interrupção que exige revisão humana; a saída e a retomada
deverão ser definidas junto das regras de transição, antes de expor a ação na interface.
`PENDENTE` e `APROVADO` continuam sendo estados comerciais do sistema da loja.

Ao entrar em `EM_ROTA`, a aplicação copia o modo da loja para
`StoreOrder.deliveryConfirmationMode` e registra `enteredRouteAt`. No modo `AUTOMATIC`,
`deliveryDueAt` é duas horas depois. Se o pedido ainda estiver em `EM_ROTA` nesse horário,
um processamento periódico baseado no prazo persistido o move para `ENTREGUE`, com
`deliveryConfirmationSource = AUTOMATIC`. No modo `MANUAL`, não há prazo e um usuário
autorizado faz a movimentação, com fonte `MANUAL`. A origem automática significa entrega
presumida, sem confirmação do destinatário. A configuração copiada preserva a regra de
pedidos já em rota quando a loja alterar seu modo posteriormente.

## Recepção de pedido aprovado (etapa 2)

Um `OWNER` ou `ADMIN` do tenant cadastra a loja em `POST /api/store-orders/stores` com
`name` e `externalCode`. A resposta traz `id` e `secret` (`whk_...`) uma única vez. O
hash da credencial fica na loja; o valor completo deve ser guardado com segurança no
sistema de pedidos correspondente. Cada loja tem sua própria credencial.

Após aprovar o pedido, a loja chama:

```http
POST /api/store-orders/stores/{storeId}/approved
Authorization: Bearer <secret-da-loja>
Content-Type: application/json

{
  "externalOrderId": "123",
  "approvedAt": "2026-11-05T12:00:00.000Z",
  "customerName": "Ana",
  "orderText": "Texto opcional do pedido",
  "items": [{
    "productCode": "42", "description": "Peça azul", "quantity": "2.0000",
    "unitPrice": "25.5000", "lineTotal": "51.0000"
  }],
  "totalAmount": "51.0000"
}
```

O `storeId` e a credencial identificam a loja e seu tenant. O payload não escolhe o
tenant e não aceita campos extras. A resposta traz `id`, `status` e `created`. A
primeira chamada cria o pedido em `SEPARANDO` e grava a entrada no histórico;
reenvios com o mesmo `externalOrderId` retornam o pedido existente. Reenvios sem revisão
podem preencher itens ausentes. A instalação atualizada envia `revision`, `cancelled` e
`colorCode` por item, com `null` para peça sem cor. Uma revisão superior atualiza itens e
total, preservando o status operacional, e `cancelled: true` move o pedido para **Excluído**.

## Cadastro de lojas no CRM

Em **Configurações → Lojas** (`/configuracoes?tab=stores`), `OWNER` e `ADMIN`
podem cadastrar cada instalação com nome, código externo único e modo de confirmação
de entrega. O cadastro devolve ID e credencial de integração, exibida somente uma vez.
Esses valores alimentam `CRM_STORE_ID` e `CRM_STORE_SECRET` na instalação da loja.

A tela permite renomear, alterar o modo entre `AUTOMATIC` e `MANUAL`, ativar/desativar
e renovar a credencial. Renovar invalida imediatamente a anterior; a instalação da
loja precisa receber a nova credencial. Uma loja inativa não recebe novos eventos de
aprovação e não aparece na seleção de pedidos. Pedidos existentes permanecem no CRM.
O modo alterado não modifica o modo copiado para pedidos que já entraram em rota.

Também permite enviar, substituir ou remover uma logo JPEG, PNG ou WebP de até 5 MB.
A imagem é otimizada e armazenada sob chave da organização. A leitura exige acesso
ao tenant e ao módulo Entregas; o arquivo aparece nos filtros e nos pedidos.

`GET /api/store-orders/stores/manage`, `PATCH /api/store-orders/stores/:storeId` e
`POST /api/store-orders/stores/:storeId/rotate-secret`, `POST` e `DELETE`
`/api/store-orders/stores/:storeId/logo` exigem `OWNER` ou `ADMIN` e
sempre escopam a loja pelo tenant da membership. Listagens e edições não retornam o
hash nem a credencial. `GET /api/store-orders/stores` continua listando apenas lojas
ativas para a tela de Entregas.

## Edição e exclusão de pedidos integrados

Abra o detalhe de um pedido do site em **Entregas**. Use **Editar quantidades** para
alterar somente a quantidade das linhas existentes. A loja identifica cada linha pela
peça e pela cor, valida o estoque e recalcula o total. Em pedidos antigos, **Carregar itens
da loja** atualiza essa identificação antes da edição.
Ao abrir a edição, o detalhe rola até o formulário, que recebe o foco.

**Excluir pedido** pede confirmação e solicita à loja a transição para `X`. A loja mantém o
registro e aplica sua regra de devolução de estoque. O CRM marca **Excluído** após a confirmação
e retira o pedido da lista em andamento e do histórico de entregues. O detalhe e o histórico
de status preservam o registro. Pedidos manuais seguem o fluxo próprio do CRM.
No celular, a confirmação usa o mesmo recuo lateral do detalhe do pedido.

As operações usam a mesma visibilidade por loja e modalidade de entrega da tela. A loja
busca comandos pendentes com `GET /api/store-orders/stores/:storeId/commands` e confirma com
`POST /api/store-orders/stores/:storeId/commands/:id/result`, usando a credencial existente.
O CRM mostra a confirmação pendente e mantém itens, total e status exibidos até receber
o resultado ou uma atualização mais recente da loja. A edição exige a revisão exibida.
Quando outra alteração já mudou a revisão, a loja devolve os dados atuais para nova conferência.

O CRM persiste a operação antes de responder. Na loja, mudanças e resultado são gravados
juntos, com o identificador do comando protegendo contra repetição. Edições e exclusões
feitas na loja reenfileiram o retrato atualizado. A entrega usa a fila de aprovações com
revisão para que a confirmação de um envio anterior preserve atualizações mais recentes.
Primeiro atualize o banco e a API do CRM com `20261204130000_store_order_sync`. Em seguida,
atualize cada instalação do sistema de pedidos para habilitar o consumo dos comandos.

## Vínculo de contato e aviso do status atual

No detalhe do pedido, a lista para vincular um contato mostra a foto de perfil ao lado do
nome e do telefone. Quando a foto está indisponível, a lista mostra as iniciais do contato.
O campo de busca fica visível enquanto os resultados rolam dentro da lista.
No celular, o botão **Vincular** fica abaixo do seletor. Nomes e telefones longos
são truncados no campo quando a largura disponível é insuficiente.

`PATCH /api/store-orders/:id/contact` vincula um contato acessível ao usuário, sempre
no mesmo tenant e respeitando as lojas às quais ele tem acesso. O vínculo não muda
o status do pedido nem cria uma movimentação de status.

O interruptor **Entrega pela Uber** aparece junto à escolha do contato nos pedidos do
site e no formulário de pedido manual. Ele começa desligado para indicar entrega por
motoboy próprio. Ligá-lo salva a marcação junto com o contato e exibe o selo **Uber**
na lista e no detalhe. A marcação serve para identificação no CRM.

`PATCH /api/store-orders/:id/contact` e `POST /api/store-orders/manual` aceitam o booleano
`uberDelivery`. Omitir o campo ao vincular preserva o tipo atual. A migration
`20261204120000_uber_deliveries` classifica os pedidos existentes e os novos sem marcação
como entrega própria. A permissão **Visualizar entregas da Uber** é gerenciada por usuário
em [Configurações → Equipe](./modules.md#módulos-por-usuário-implementado).

| Status ao vincular | Comportamento |
| --- | --- |
| Pendente ou Separando | Salva o contato para os próximos avisos, sem enviar mensagem. |
| Separado | Coloca na fila o aviso de que o pedido está separado e pronto para envio. |
| Em rota | Coloca na fila somente o aviso de que o pedido saiu para entrega. |
| Observação ou Entregue | Salva o vínculo sem enviar aviso. |

O aviso faz parte da ação em Entregas. Ele usa o WhatsApp vinculado à loja e exige
Atendimento habilitado na organização. O acesso individual a Atendimento continua necessário
para abrir o módulo e consultar a mensagem registrada. A resposta inclui `contactNotification`
(`QUEUED`, `FAILED` ou `SKIPPED`) e a tela informa o resultado. `QUEUED` indica que o aviso
foi registrado na mesma transação do vínculo; o envio acontece depois, pela
[fila de avisos ao cliente](#fila-de-avisos-ao-cliente). Falta de contato, WhatsApp não
configurado na loja, Atendimento desabilitado e telefone ausente retornam `FAILED` sem
registrar aviso e preservam o vínculo. Não há envio por outra instância escolhida
automaticamente. Repetir o vínculo com o mesmo contato não registra outro aviso. Alterações
concorrentes do pedido são rejeitadas para evitar sobrescrever outro vínculo ou duplicar o aviso.
Nas mudanças para Separado e Em rota, `PATCH /api/store-orders/:id/status` registra o aviso
da mesma forma e retorna `statusNotification`. A tela mantém o detalhe aberto e informa que
o aviso está na fila ou o motivo de não ter sido registrado, com o status atualizado.

### Fila de avisos ao cliente

Cada aviso de **Separado** e **Em rota** fica em `store_order_customer_notices`, uma linha por
mudança de status e contato. Esse registro impede avisar duas vezes a mesma atualização ao mesmo
contato. Uma nova mudança de status descarta o aviso pendente do pedido, e a troca de contato
descarta o aviso pendente do contato anterior. Ao voltar para um contato anterior, o aviso é
registrado de novo somente se ainda não tiver sido enviado a ele.

O job `store-order.customer-notice.dispatch` roda a cada 2 segundos pela fila BullMQ. Cada
WhatsApp envia um aviso por vez: a vez de envio é reservada de forma atômica em
`store_order_notice_slots`, e o próximo aviso do mesmo WhatsApp só sai depois do intervalo
configurado em [Configurações → WhatsApp](./settings.md#whatsapp) (padrão de 10 segundos, de 5
a 600). WhatsApps diferentes enviam em paralelo, e várias atendentes movendo pedidos ao mesmo
tempo compartilham a mesma fila. Com o WhatsApp livre, o aviso sai em até 2 segundos. Cada
pedido gera a própria mensagem, com o texto atual, registrada no Atendimento.

Antes do envio, o serviço confere se o pedido continua no status avisado, com o mesmo contato
e com o mesmo WhatsApp na loja. Caso contrário, o aviso é descartado (`ORDER_STATUS_CHANGED`,
`ORDER_CONTACT_CHANGED` ou `STORE_WHATSAPP_CHANGED`). Assim, um aviso de Separado ainda
pendente não sai depois que o pedido entrou em rota, foi entregue ou foi excluído.

| Resultado do envio | Aviso | Próximo envio pelo WhatsApp |
| --- | --- | --- |
| Aceito | Enviado | Após o intervalo |
| Limite do WhatsApp (HTTP 429) | Até 3 tentativas, com espera de 1 e 2 minutos | Pausa pelo mesmo tempo |
| Conexão recusada (HTTP 401 ou 403) | Até 3 tentativas, com espera de 15 minutos | Pausa de 15 minutos |
| Indisponibilidade (HTTP 5xx) | Até 3 tentativas, com espera de 1 e 2 minutos | Após o intervalo |
| Outra recusa (HTTP 4xx, como número sem WhatsApp) | Não enviado, sem nova tentativa | Após o intervalo |
| Sem resposta ou tempo esgotado | Não enviado, sem reenvio automático | Após o intervalo |
| WhatsApp desconectado | Continua na fila, sem gastar tentativa | Aguarda a reconexão |

Cada tentativa registra uma mensagem no Atendimento. Um aviso que passa 6 horas na fila é
descartado (`NOTICE_EXPIRED`). Um envio interrompido é conferido pela mensagem registrada: se
o WhatsApp aceitou a mensagem, o aviso fica como enviado; se a mensagem não chegou a ser criada,
o aviso volta para a fila; nos demais casos, fica como não enviado, sem reenvio automático, para
evitar duplicidade. Confira a conversa no Atendimento antes de reenviar manualmente.

O detalhe do pedido mostra a seção **Avisos ao cliente** com os cinco avisos mais recentes:
**Na fila**, **Enviando**, **Enviado às hh:mm**, **Nova tentativa às hh:mm**, **Não enviado** ou
**Descartado**, com o motivo quando houver. O card exibe o alerta **Aviso não enviado** quando o
último aviso do status atual falhou ou expirou. `GET /api/store-orders` retorna
`customerNoticeFailed`, e `GET /api/store-orders/:id` retorna `customerNotices` com `orderStatus`,
`status`, `attempts`, `queuedAt`, `nextAttemptAt`, `sentAt`, `updatedAt` e `reason`, sem o
código interno. A tela é atualizada pelo evento `store-order.updated` emitido após cada envio.

Os logs `store-order.customer-notice.queued`, `not-queued`, `sent`, `retry`, `failed` e
`discarded` identificam o tenant, o pedido, o aviso, o status e o código, sem texto da mensagem,
telefone ou credenciais.

Implantação: aplique as migrations `20261206120000_whatsapp_store_order_notice_interval` e
`20261206120100_store_order_customer_notices` e publique a API e o frontend juntos, porque as
respostas passam de `SENT` para `QUEUED`. Os WhatsApps existentes começam com intervalo de
10 segundos.

## Tela de Entregas

A rota `/entregas` abre a lista de pedidos em andamento. O ícone de caixa com confirmação
no cabeçalho mostra a quantidade de entregues e alterna para o histórico, ordenado por data
de entrega. A busca por pedido ou cliente e o filtro por loja funcionam nas duas listas.
Os filtros de loja exibem o logo ou as iniciais quando a imagem está indisponível.
Os contadores abrangem todos os pedidos acessíveis que correspondem à loja e à busca.
No celular, a lupa ao lado de **Entrega** abre e foca o campo de busca. O botão de fechar
recolhe o campo e limpa o termo digitado. A partir de `md`, o campo fica sempre visível.
A lista é paginada em até 200 pedidos por página. Cada card de status filtra a lista antes
da paginação. A API `GET /api/store-orders` aceita `status` e `page` e retorna os contadores
por status junto com os dados da página.
Na lista de pedidos em andamento, **Separando** e **Pendente** compartilham a primeira
prioridade. Em seguida aparecem **Observação**, **Separado** e **Em rota**, nessa ordem.
Dentro de cada grupo, os pedidos mais recentes aparecem primeiro.
A organização escolhe quais desses cards aparecem em **Configurações → Lojas**.
Os cards visíveis dividem automaticamente a largura disponível na tela.
Somente `OWNER` e `ADMIN` alteram a escolha; ela vale para todos os usuários da organização
e é persistida no CRM. A lista e a busca incluem os pedidos em andamento de todos os status.
Se o card usado como filtro for ocultado, a tela volta a exibir todos os pedidos em andamento.
Mudanças são propagadas por realtime, com nova consulta periódica como recuperação.
A lista é exibida em uma área com rolagem para não aumentar indefinidamente a página.
No celular, os cards exibem o cliente na primeira linha e a loja, o identificador do pedido
e os selos na segunda. O endereço aparece em uma linha adicional quando disponível.

Novos pedidos e mudanças emitem `store-order.updated` à sala do tenant. O evento
solicita uma nova consulta e carrega um objeto vazio. A API aplica o acesso por loja
e por modalidade de entrega a cada consulta. A tela também consulta ao reconectar
e a cada 30 segundos para recuperar eventos perdidos.

### Movimentação em lote

Em **Entrega**, use **Selecionar pedidos** no cabeçalho e marque os pedidos na lista. No celular,
a ação aparece como um ícone ao lado da lupa. **Selecionar todos** no celular, ou **Selecionar
todos da lista** nas demais telas, marca somente os pedidos exibidos pelos filtros atuais.
Ao iniciar a seleção, a tela rola até os controles de movimentação em lote.
Mudanças nos filtros encerram a seleção.
O campo **Status de destino** oferece as transições permitidas para todos os pedidos marcados.
No celular, o campo e o botão **Mover** ficam na mesma linha.

**Mover pedidos** chama `PATCH /api/store-orders/:id/status` para cada pedido, com até quatro
requisições simultâneas. Cada atualização conserva as regras de transição, acesso por loja,
histórico e o registro dos avisos de **Separado** e **Em rota** na
[fila do WhatsApp da loja](#fila-de-avisos-ao-cliente), que envia um aviso por vez respeitando
o intervalo configurado.
Uma confirmação flutuante mostra por cinco segundos quantos pedidos foram atualizados, quantos
avisos entraram na fila e quantos pedidos tiveram falhas. O ícone **Ver falhas do último lote**
no cabeçalho abre os motivos por pedido. Uma falha no aviso preserva a atualização de status.
Falhas no envio posterior aparecem no card e no detalhe do pedido.
Somente as atualizações sem confirmação ficam selecionadas para uma nova tentativa.

### Lembrete de separação

Em **Configurações → Lojas**, administradores podem definir um prazo de 5 a 1.440 minutos.
O prazo conta desde a aprovação do pedido integrado ou desde a criação do pedido manual no CRM.
A verificação a cada minuto marca como **Atrasado** os pedidos ainda
em **Pendente** ou **Separando** e tenta enviar o push aos aparelhos elegíveis.
O WhatsApp usa esse mesmo prazo como intervalo entre avisos de atraso. Com 5 minutos configurados,
por exemplo, o primeiro aviso de atraso é devido após 5 minutos da aprovação ou criação,
e o próximo após 5 minutos do último envio,
enquanto o pedido ainda estiver em **Pendente** ou **Separando**. O prazo em branco
desativa o lembrete para a loja.

Em **Configurações → Lojas**, a opção **Enviar lembrete de separação pelo WhatsApp**
pausa ou retoma os avisos de pedido novo e de atraso para cada loja. O intervalo, os destinatários e o histórico ficam
salvos durante a pausa. O selo **Atrasado** e o push do app continuam seguindo o prazo da loja.
Ao reativar, a próxima verificação considera os pedidos pendentes e o último envio registrado.

Para enviar também pelo WhatsApp, vincule uma instância conectada à loja. Em **Destinatários do lembrete
por WhatsApp**, abra **Escolher contatos**, busque por nome ou telefone, marque até 20 contatos e clique
em **Salvar destinatários**. A agenda inclui apenas contatos com número discável cujo identificador de instância
corresponde ao WhatsApp conectado da loja. Números que a Evolution identifica apenas como participantes
de grupos ou contatos não salvos ficam fora. Números repetidos aparecem uma vez, com foto de perfil
quando disponível. A foto também aparece nos destinatários selecionados. A API aplica o mesmo filtro
ao validar novas escolhas. Somente administradores com acesso
ao módulo podem consultar a agenda do lembrete (`GET /api/store-orders/stores/:storeId/reminder-contacts`)
e editar os destinatários. Destinatários já salvos podem ser removidos mesmo com a instância desconectada.
Ao trocar o WhatsApp vinculado, selecione os destinatários na agenda da nova instância.
O pedido aprovado no sistema integrado ou criado manualmente no CRM entra na fila do aviso de
pedido novo para os destinatários selecionados naquele momento. A próxima verificação envia esse aviso
uma vez por destinatário, enquanto o pedido estiver dentro do prazo e em **Pendente** ou **Separando**.
Reenvios do pedido pela integração e mudanças de status, inclusive em lote, não geram novos avisos.
Quando o prazo vence, o pedido passa a ser elegível ao lembrete de atraso.

Por verificação, cada destinatário recebe uma mensagem por loja com os pedidos novos e os atrasados
cujo envio está pendente. Cada seção lista até 20 pedidos e informa quantos mais estão incluídos.
Pedidos integrados exibem o número primeiro, seguido do contato vinculado quando
houver. Pedidos manuais exibem o nome do cliente primeiro, quando disponível, seguido de
**Pedido criado manualmente**.

O tempo de espera usa a maior unidade completa: dias a partir de 24 horas, horas a partir de
60 minutos, minutos a partir de 60 segundos e segundos abaixo disso. Pedidos manuais usam o
instante da criação. O resumo é enviado em texto, sem o link do CRM e com a prévia de links
desativada. Salvar a lista vazia desativa o envio pelo WhatsApp.

O envio usa a instância ativa e conectada da própria loja. O último envio aceito pela Evolution é
gravado por pedido, destinatário e tipo de aviso. Uma instância desconectada deixa o envio pendente
até reconectar, enquanto o pedido estiver elegível.
Uma falha da Evolution gera nova tentativa para o destinatário afetado após pelo menos um minuto.
Após três falhas no mesmo aviso, o serviço aguarda o intervalo configurado antes de tentar de novo,
desde que o pedido continue em separação. Quando a resposta do provedor se perde após aceitar a
mensagem, a nova tentativa pode duplicar o aviso para aquele destinatário.

A migration `20261130120000_store_separation_reminder_whatsapp` começa com uma lista vazia nas lojas existentes.
A migration `20261130130000_store_order_whatsapp_reminder_delivery` acrescenta o histórico por
destinatário. Na primeira execução após essa atualização, pedidos atrasados ainda em separação entram
na fila de envio dos destinatários configurados. O histórico anterior do selo não informa se houve
envio por WhatsApp.
A migration `20261202120000_store_separation_reminder_whatsapp_enabled` adiciona a opção por loja,
habilitada por padrão para preservar o envio das lojas já configuradas. A API aceita
`separationReminderWhatsAppEnabled` como booleano em `PATCH /api/store-orders/stores/:storeId`.
A migration `20261204160000_store_order_new_whatsapp_notice` preserva o histórico de atrasos e
acrescenta o registro por tipo de aviso. O aviso de pedido novo começa a valer para pedidos
recebidos depois da atualização, com o envio pelo WhatsApp habilitado e configurado na loja.

### Pedido manual e detalhe

Na tela **Entrega**, o botão flutuante de **+** no canto inferior direito abre o formulário.
No celular, ele fica acima da navegação inferior. O menu lateral destaca **Entrega** na
listagem e **Novo pedido** enquanto o formulário está aberto em `/entregas?novo=1`.

O formulário exige loja, contato do tenant e texto.
No celular, o formulário fica dentro da altura visível e rola internamente quando
necessário, mantendo o botão **Criar pedido** acessível.
O CRM grava o texto no pedido, sem abrir conversa ou enviar mensagem ao contato durante
o cadastro. O pedido é criado com `externalOrderId` no formato `manual:<uuid>` e origem
`CRM_MANUAL` no histórico. Esse registro não representa automaticamente uma venda
ou movimentação de estoque na loja. Um pedido recebido da loja e um pedido manual
nunca se confundem pelo identificador externo.
Se o cadastro falhar, a tela mantém os dados preenchidos. Novas tentativas com os mesmos
dados reutilizam o `requestId` para evitar duplicação se a resposta da API se perder.

O detalhe permite apenas transições previstas no backend e registra o autor pela
membership ativa. Os botões de transição usam as cores dos status exibidos nos cards.
Entrar em `EM_ROTA` copia o modo da loja e grava o prazo de duas
horas quando automático. O job `store-order.delivery.scan` consulta os prazos vencidos
a cada minuto, por tenant, e confirma somente pedidos ainda em rota no modo automático.
A transição e o histórico são atômicos e idempotentes; a origem é `AUTO_DELIVERY`, sem
autor humano, e a tela recebe `store-order.updated`. Após reiniciar a API, os prazos
vencidos ainda são encontrados no banco. O job usa a fila configurada por `QUEUE_DRIVER`
(`bullmq` com Redis no servidor). Se o módulo Entregas estiver desabilitado para a organização,
o processamento aguarda a reativação. No modo manual, o prazo fica vazio e a entrega
continua dependendo da ação de um usuário. Sair de rota para `OBSERVACAO` cancela o prazo.
A mudança da configuração da loja não altera pedidos que já entraram em rota.
Os status operacionais de separação e entrega são mantidos no CRM.

Ao abrir um pedido, `GET /api/store-orders/:id` busca os itens, quantidades, preços
unitários e total gravados no CRM, sempre com escopo do tenant. A listagem não envia
os itens de todos os pedidos. Pedidos manuais e aprovações antigas sem esses dados
continuam exibindo o texto do pedido; as lojas não reenviam automaticamente saídas
já entregues antes desta atualização.
No celular, cada item aparece em um cartão com quantidade, valor unitário e total visíveis;
em telas maiores, os itens aparecem em tabela.

Na implantação, aplique a migration do CRM e atualize a API do CRM antes de atualizar
as lojas. A API anterior rejeita os novos campos. O payload continua aceitando pedidos
de instalações que ainda não enviam itens.

As migrations são `20261105090000_store_order_foundation` e
`20261105100000_store_inbound_secret`; `20261107090000_store_logos` acrescenta o
armazenamento da logo e `20261107190000_store_order_items` guarda os itens e o total.
`20261107200000_delivery_visible_statuses` guarda os cards visíveis da organização;
organizações existentes começam com todos os cards habilitados.
O sistema de pedidos registra a aprovação em
uma fila local persistente e envia ao endpoint acima em segundo plano. Cada instalação
configura URL, ID e credencial próprios. Ver `docs/crm-order-approval.md` no repositório
do sistema de pedidos.
