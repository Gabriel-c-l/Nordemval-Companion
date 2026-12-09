# Visão do Produto — Nordemval Companion

[English](vision.md) | [Português](vision.pt-BR.md)

## 1. Visão Geral

Nordemval Companion é uma aplicação web desenvolvida para aprimorar a experiência de RPG de mesa, conectando mestres e jogadores por meio de gerenciamento de campanhas, investigações interativas e comunicação em tempo real.

A plataforma pretende oferecer um ambiente digital compartilhado onde os jogadores interagem com o conteúdo da campanha enquanto os mestres administram o mundo, distribuem informações e acompanham a campanha.

## 2. Público-Alvo

### Mestres
Responsáveis por gerenciar a campanha, organizar seu conteúdo, controlar a distribuição de informações e acompanhar as atividades dos jogadores.

### Jogadores
Responsáveis por gerenciar seus personagens, registrar descobertas, organizar evidências, interagir com o conteúdo da campanha e participar da narrativa compartilhada.

## 3. Funcionalidades Principais

### 3.1 Painel do Mestre

- Acompanhar jogadores conectados e suas atividades atuais.
- Organizar informações da campanha utilizando pastas e documentos.
- Manter uma biblioteca privada de imagens, cartas, itens, personagens, locais e outros recursos.
- Distribuir conteúdos para jogadores específicos ou para todo o grupo.
- Acessar anotações e murais de investigação dos jogadores, conforme as regras de permissão da plataforma.
- Gerenciar lojas, disponibilidade de itens, preços e economia da campanha.
- Manter anotações privadas e segredos da campanha.

### 3.2 Área dos Jogadores

- Visualizar e gerenciar fichas digitais de personagens.
- Registrar a história dos personagens e anotações pessoais.
- Gerenciar inventário, equipamentos e dinheiro.
- Criar murais visuais de investigação utilizando textos, imagens, documentos e conexões.
- Organizar informações descobertas e teorias pessoais.
- Manter anotações sobre personagens conhecidos e NPCs.
- Receber novos conteúdos do mestre em tempo real.

### 3.3 Distribuição de Conteúdo

O mestre deve conseguir selecionar conteúdos de sua biblioteca privada e distribuí-los sem precisar modificar o código da aplicação.

Os conteúdos previstos incluem documentos, cartas, imagens, personagens, itens e outros recursos da campanha.

Os jogadores devem receber novos conteúdos por meio de notificações em tempo real e poder consultá-los posteriormente.

### 3.4 Investigação Interativa

Os jogadores terão um espaço visual flexível onde poderão:

- Adicionar cartões de texto e imagens.
- Organizar e movimentar elementos livremente.
- Conectar informações relacionadas utilizando linhas visuais.
- Criar hipóteses e organizar evidências.
- Salvar automaticamente o espaço de investigação.

### 3.5 Loja e Economia

A plataforma deverá oferecer uma loja da campanha, na qual o mestre poderá cadastrar e gerenciar itens.

Os jogadores poderão consultar os itens disponíveis e realizar compras utilizando o dinheiro de seus personagens.

As compras deverão atualizar os inventários e o dinheiro dos jogadores de maneira consistente.

## 4. Princípios do Produto

- Sincronização em tempo real entre mestres e jogadores.
- Experiência responsiva para computadores e dispositivos móveis.
- Design prioritariamente mobile para os jogadores.
- Experiência de gerenciamento voltada para computadores na área do mestre.
- Separação clara entre informações privadas e compartilhadas.
- Salvamento automático e persistência confiável dos dados.
- Controle de acesso seguro e proteção contra acessos não autorizados.
- Gerenciamento de conteúdo sem necessidade de alterações no código.
- Identidade visual própria, inspirada nas temáticas de fantasia e investigação do produto.

## 5. Estratégia da Plataforma

A primeira versão será uma aplicação web responsiva, hospedada no computador do mestre e acessada pelos demais participantes por meio da mesma rede local (LAN).

Os jogadores não precisarão instalar um aplicativo. O computador que hospeda a aplicação deverá permanecer ligado enquanto o grupo estiver usando a plataforma. O acesso de fora da rede local não faz parte da primeira versão.

As camadas de hospedagem e armazenamento deverão permanecer separadas das funcionalidades centrais do produto, permitindo avaliar uma hospedagem remota no futuro sem precisar reconstruir toda a aplicação.

## 6. Prioridades de Desenvolvimento

O projeto será desenvolvido gradualmente.

Prioridades iniciais:
1. Autenticação de usuários e permissões de acesso.
2. Painéis do mestre e dos jogadores.
3. Biblioteca de conteúdo da campanha.
4. Distribuição de conteúdo e notificações em tempo real.
5. Fichas de personagens e gerenciamento de inventário.
6. Murais interativos de investigação.
7. Loja e economia da campanha.

## 7. Escopo do Projeto

Nordemval Companion é focado principalmente no gerenciamento narrativo de campanhas e na interação entre jogadores.

Uma mesa virtual completa com mapas táticos, comunicação por voz e sistemas automatizados de combate não faz parte do escopo inicial de desenvolvimento.

## 8. Status do Projeto

Este documento descreve a visão pretendida para o produto. A arquitetura, os detalhes de implementação e as funcionalidades individuais ainda estão sujeitos a avaliação durante o desenvolvimento.

**Status:** Implementação inicial
