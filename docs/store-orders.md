# Pedidos das lojas — fluxo operacional

> Status: base de dados, recepção de pedidos aprovados, tela de Entregas e confirmação automática
> implementadas. Envio de status à loja e permissões por loja ainda
> não estão implementados.

Entregas é controlado pelo módulo `deliveries` da organização. Ao desabilitá-lo,
o menu, a tela e as operações da API ficam indisponíveis. O sistema de pedidos
preserva aprovações pendentes na fila local e volta a tentar após a reativação.

## Responsabilidades

Cada loja opera seu próprio sistema de pedidos e banco de dados. O pedido nasce na loja;
itens, valores, estoque e aprovação comercial continuam sob responsabilidade dela. O CRM
centraliza o andamento operacional após a aprovação. Não há acesso direto entre bancos.

Quando o sistema da loja aprova um pedido, ele deverá comunicar o fato ao CRM. O CRM cria
ou atualiza um `StoreOrder` identificado por `(storeId, externalOrderId)` e inicia seu status
em `PENDENTE_SEPARACAO`. Repetir o mesmo evento não pode criar outro pedido. Pedido ainda
pendente de aprovação na loja não aparece no fluxo operacional do CRM.

O usuário movimentará o pedido no CRM. Cada mudança confirmada será registrada em
`StoreOrderStatusChange` e, em etapa posterior, enviada ao sistema da loja como evento
idempotente. A cópia do status operacional na loja não deve ser editada de forma independente.
Falhas de entrega do evento deverão ser mostradas como falha de sincronização, sem desfazer
uma movimentação já confirmada no CRM.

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

`PENDENTE_SEPARACAO → SEPARANDO → SEPARADO → EM_ROTA → ENTREGUE` é o caminho normal.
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
primeira chamada cria o pedido em `PENDENTE_SEPARACAO` e grava a entrada no histórico;
reenvios com o mesmo `externalOrderId` retornam o pedido existente sem reabrir o
status nem criar outro histórico. Um reenvio pode preencher itens ausentes em pedidos
recebidos antes desta atualização, mas não altera itens já gravados. Correções posteriores
dos itens e valores precisam de contrato próprio.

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

## Contrato a implementar nas próximas etapas

Atualizações posteriores dos dados vindos da loja ainda precisam de contrato próprio.

## Vínculo de contato e aviso do status atual

No detalhe do pedido, a lista para vincular um contato mostra a foto de perfil ao lado do
nome e do telefone. Quando a foto está indisponível, a lista mostra as iniciais do contato.
O campo de busca fica visível enquanto os resultados rolam dentro da lista.

`PATCH /api/store-orders/:id/contact` vincula um contato acessível ao usuário, sempre
no mesmo tenant e respeitando as lojas às quais ele tem acesso. O vínculo não muda
o status do pedido nem cria uma movimentação de status.

| Status ao vincular | Comportamento |
| --- | --- |
| Pendente ou Separando | Salva o contato para os próximos avisos, sem enviar mensagem. |
| Separado | Envia o aviso de que o pedido está separado e pronto para envio. |
| Em rota | Envia somente o aviso de que o pedido saiu para entrega. |
| Observação ou Entregue | Salva o vínculo sem enviar aviso. |

O envio usa o WhatsApp vinculado à loja e exige Atendimento disponível para a
organização e para o membro. A mensagem fica registrada no Atendimento. A resposta
inclui `contactNotification` (`SENT`, `FAILED` ou `SKIPPED`) e a tela informa o resultado.
Uma falha de envio preserva o vínculo; ausência de WhatsApp na loja também é informada.
Repetir o vínculo com o mesmo contato não reenvia a mensagem. Alterações concorrentes
do pedido são rejeitadas para evitar sobrescrever outro vínculo ou duplicar o aviso.
Nas mudanças para Separado e Em rota, `PATCH /api/store-orders/:id/status` também
aguarda o resultado do envio e retorna `statusNotification`. A tela mantém o detalhe
aberto para informar sucesso ou falha, com o status atualizado. Falta de contato,
WhatsApp não configurado na loja, telefone ausente e conexão indisponível têm retorno
explícito; não há envio por outra instância escolhida automaticamente. O envio usa
o mesmo fluxo registrado no Atendimento utilizado ao vincular o contato. Falhas não
disparam novas tentativas automáticas nesse fluxo; a mensagem que foi gravada pode ser
conferida e reenviada pelo Atendimento. Os logs `store-order.status-message.sent` e
`store-order.status-message.failed` identificam o pedido, o status e o resultado sem
incluir texto da mensagem, telefone ou credenciais.

## Tela de Entregas

A rota `/entregas` mostra filtros por loja, busca por pedido/cliente, contadores por
status e os 200 pedidos em andamento mais recentes. Os pedidos entregues ficam fora da lista,
da busca e dos contadores, com o registro de entrega preservado. Os filtros de loja exibem o logo
ou as iniciais quando a imagem está indisponível. Os contadores consultam todos os pedidos filtrados.
A lista tem limite explícito enquanto não houver paginação. Cada etapa em andamento, incluindo
"Pendente" e "Separando", tem contagem e filtro próprios.
A organização escolhe quais desses cards aparecem em **Configurações → Lojas**.
Os cards visíveis dividem automaticamente a largura disponível na tela.
Somente `OWNER` e `ADMIN` alteram a escolha; ela vale para todos os usuários da organização
e é persistida no CRM. A lista e a busca incluem os pedidos em andamento de todos os status.
Se o card usado como filtro for ocultado, a tela volta a exibir todos os pedidos em andamento.
Mudanças são propagadas por realtime, com nova consulta periódica como recuperação.
A lista é exibida em uma área com rolagem para não aumentar indefinidamente a página.

Novos pedidos e mudanças de status emitem `store-order.updated` apenas à sala do
tenant no realtime. A tela invalida sua lista ao receber o evento ou reconectar e
consulta novamente a cada 30 segundos para recuperar eventos perdidos.

### Lembrete de separação

Em **Configurações → Lojas**, administradores podem definir um prazo de 5 a 1.440 minutos
desde a aprovação. A verificação a cada minuto marca como **Atrasado** os pedidos ainda
em **Pendente** ou **Separando** e tenta enviar o push aos aparelhos elegíveis.
O WhatsApp usa esse mesmo prazo como intervalo entre avisos. Com 5 minutos configurados, por exemplo,
o primeiro aviso é devido após 5 minutos da aprovação e o próximo após 5 minutos do último envio,
enquanto o pedido ainda estiver em **Pendente** ou **Separando**. O prazo em branco
desativa o lembrete para a loja.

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
Por verificação, cada destinatário recebe um resumo dos pedidos atrasados naquela loja cujo envio ainda está pendente,
com o número, o nome do contato vinculado quando houver e o tempo de espera de até 20 pedidos.
O tempo aparece em dias, horas e minutos conforme a duração
(por exemplo, `24 dias, 22 h e 27 min`). O resumo inclui o link para Entregas quando `APP_URL`
está configurada com a URL pública do frontend. Salvar a lista vazia desativa o envio pelo WhatsApp.

O envio usa a instância ativa e conectada da própria loja. O último envio aceito pela Evolution é
gravado por pedido e destinatário. Uma instância desconectada deixa o envio pendente até reconectar.
Uma falha da Evolution gera nova tentativa para o destinatário afetado após pelo menos um minuto.
Após três falhas no mesmo aviso, o serviço aguarda o intervalo configurado antes de tentar de novo,
desde que o pedido continue em separação. Quando a resposta do provedor se perde após aceitar a
mensagem, a nova tentativa pode duplicar o aviso para aquele destinatário.

A migration `20261130120000_store_separation_reminder_whatsapp` começa com uma lista vazia nas lojas existentes.
A migration `20261130130000_store_order_whatsapp_reminder_delivery` acrescenta o histórico por
destinatário. Na primeira execução após essa atualização, pedidos atrasados ainda em separação entram
na fila de envio dos destinatários configurados. O histórico anterior do selo não informa se houve
envio por WhatsApp.

### Pedido manual e detalhe

Na tela **Entrega**, o botão flutuante de **+** no canto inferior direito abre o formulário.
No celular, ele fica acima da navegação inferior. O menu lateral destaca **Entrega** na
listagem e **Novo pedido** enquanto o formulário está aberto em `/entregas?novo=1`.

O formulário exige loja, contato do tenant, WhatsApp conectado e texto.
No celular, o formulário fica dentro da altura visível e rola internamente quando
necessário, mantendo a ação de envio acessível.
O CRM inicia ou retoma a conversa com o contato, envia o texto pelo WhatsApp e
cria um pedido manual com `externalOrderId` gerado no formato `manual:<uuid>` e origem
`CRM_MANUAL` no histórico. Esse registro não representa automaticamente uma venda
ou movimentação de estoque na loja. Um pedido recebido da loja e um pedido manual
nunca se confundem pelo identificador externo.
Se a mensagem for enviada mas o cadastro do pedido falhar, a tela mantém o formulário
e permite tentar salvar sem reenviar o texto. O cadastro usa `requestId` estável nas
tentativas para evitar duplicar o pedido se a resposta da API se perder.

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
A publicação das mudanças para o sistema da loja continua sendo uma etapa própria;
até lá, o status é confirmado somente no CRM.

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

Evento do CRM para a loja: ID estável do evento, `externalOrderId`, status operacional,
data da mudança e versão/ordem da mudança. O receptor deverá rejeitar eventos antigos e
deduplicar repetições. A entrega confiável requer uma fila persistente de saída e histórico
de tentativas. Endpoints, credenciais e políticas de retry serão definidos antes da
implementação da integração.

As migrations são `20261105090000_store_order_foundation` e
`20261105100000_store_inbound_secret`; `20261107090000_store_logos` acrescenta o
armazenamento da logo e `20261107190000_store_order_items` guarda os itens e o total.
`20261107200000_delivery_visible_statuses` guarda os cards visíveis da organização;
organizações existentes começam com todos os cards habilitados.
O sistema de pedidos registra a aprovação em
uma fila local persistente e envia ao endpoint acima em segundo plano. Cada instalação
configura URL, ID e credencial próprios. Ver `docs/crm-order-approval.md` no repositório
do sistema de pedidos.
