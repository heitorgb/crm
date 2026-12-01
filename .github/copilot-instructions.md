# Instruções para o GitHub Copilot

A fonte oficial de verdade deste repositório é:

- [AGENTS.md](../AGENTS.md) — arquitetura, multi-tenancy, segurança e regras obrigatórias.
- [CONTRIBUTING.md](../CONTRIBUTING.md) — fluxo de contribuição, padrão de commits e Pull Requests.

Consulte os dois arquivos antes de sugerir ou alterar código. Este documento é apenas um atalho de
compatibilidade e não substitui as regras oficiais.

Lembretes operacionais:

- Analise o código existente e respeite os padrões do projeto antes de propor alterações.
- Não altere arquivos fora do escopo solicitado.
- Use o formato de commit `tipo(escopo): descrição objetiva`, com corpo para alterações funcionais.
- A mensagem de commit é documentação técnica; a descrição do Pull Request comunica as novidades ao
  cliente, organizadas por módulo, sem informações internas.
- Nunca inclua secrets, credenciais ou dados sensíveis em código, commits ou Pull Requests.
- Não afirme que testes passaram sem executá-los.
- Não faça commit, push, merge ou deploy sem autorização.
