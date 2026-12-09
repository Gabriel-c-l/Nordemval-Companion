# Nordemval Companion

[English](README.md) | [Português](README.pt-BR.md)

**Um ambiente de RPG de mesa acessado pelo navegador.**

Nordemval Companion conecta mestres e jogadores por meio de gerenciamento de campanha, investigações compartilhadas e comunicação em tempo real.

## Plataforma Inicial

A primeira versão será executada no computador do mestre e acessada pelo navegador, usando a mesma rede local (LAN). Os jogadores não precisam instalar um aplicativo nem contratar uma hospedagem paga.

O computador que hospeda a aplicação precisa permanecer ligado enquanto o grupo estiver usando a plataforma. O acesso pela internet, fora da rede local, não faz parte da primeira versão.

## Áreas Planejadas

### Mestre
- Acompanhar jogadores conectados e suas atividades atuais.
- Organizar o conteúdo da campanha em uma biblioteca privada.
- Distribuir documentos, imagens, cartas, personagens e itens para jogadores selecionados.
- Manter anotações privadas e segredos da campanha.
- Consultar anotações e murais de investigação dos jogadores conforme as permissões.
- Gerenciar a loja e a economia da campanha.

### Jogadores
- Consultar e atualizar fichas digitais de personagens.
- Escrever histórias e diários dos personagens.
- Gerenciar inventário e dinheiro.
- Criar murais visuais de investigação com textos, imagens, documentos e conexões.
- Manter anotações pessoais sobre personagens descobertos.
- Receber conteúdos do mestre em tempo real.

## Tecnologias

A implementação inicial utiliza:
- React e TypeScript para a aplicação web.
- Node.js, Express e Socket.IO para o servidor local e os eventos em tempo real.
- Vite para o ambiente de desenvolvimento.

Persistência de dados, controle de acesso e edição colaborativa serão adicionados nas próximas etapas.

## Estrutura do Projeto

```text
apps/
  web/       Aplicação React acessada pelo navegador
  server/    API e servidor local em tempo real
packages/
  shared/    Tipos e utilitários compartilhados (planejado)
docs/
  product/
  architecture/
  design/
  development/
```

## Status do Desenvolvimento

**Implementação inicial.** A branch atual contém o primeiro protótipo de presença em tempo real na rede local. A interface de teste é intencionalmente básica e temporária; o visual definitivo será implementado a partir do trabalho no Figma.

Consulte [Desenvolvimento Local e Testes na LAN](docs/development/local-testing.pt-BR.md) para ver as instruções de execução.

## Direção Visual

O design visual está sendo desenvolvido separadamente no Figma. A estrutura e as funcionalidades serão implementadas gradualmente e depois alinhadas ao design aprovado.

## Autor

Projeto pessoal de engenharia de software inspirado na campanha de RPG de mesa Nordemval.
