# Nordemval Companion

[English](README.md) | [Português](README.pt-BR.md)

**Uma plataforma de gerenciamento de campanhas de RPG de mesa acessada pelo navegador.**

Nordemval Companion conecta Mestres e jogadores por meio de gerenciamento de campanha, investigações compartilhadas e comunicação em tempo real.

## Plataforma Inicial

A primeira versão é executada no computador do Mestre e acessada pelo navegador, usando a mesma rede local (LAN). Os jogadores não precisam instalar um aplicativo nem contratar uma hospedagem paga.

O computador que hospeda a aplicação precisa permanecer ligado enquanto o grupo estiver usando a plataforma. O acesso pela internet, fora da rede local, não faz parte da primeira versão.

## Contas e Campanhas

- A primeira conta criada no servidor é a conta Mestre.
- Os cadastros seguintes são contas de jogadores.
- Cada conta usa nome, senha e, para jogadores, nome do personagem. Não é necessário e-mail.
- Ao criar uma campanha, o Mestre escolhe a pasta de destino em uma janela do Windows; o Nordemval cria uma pasta própria para ela.
- Jogadores online na rede local podem receber convites do Mestre e precisam aceitá-los.
- Contas, sessões, campanhas, membros e convites são armazenados em SQLite na pasta local data/.

## Áreas Planejadas

### Mestre

- Acompanhar jogadores conectados e suas atividades atuais.
- Criar campanhas e convidar jogadores online.
- Organizar o conteúdo da campanha em uma biblioteca privada.
- Distribuir documentos, imagens, cartas, personagens e itens para jogadores selecionados.
- Manter anotações privadas e segredos da campanha.
- Consultar anotações e murais de investigação dos jogadores conforme as permissões.
- Gerenciar a loja e a economia da campanha.

### Jogadores

- Entrar em campanhas por meio de convites.
- Consultar e atualizar fichas digitais de personagens.
- Escrever histórias e diários dos personagens.
- Gerenciar inventário e dinheiro.
- Criar murais visuais de investigação com textos, imagens, documentos e conexões.
- Manter anotações pessoais sobre personagens descobertos.
- Receber conteúdos do Mestre em tempo real.

## Tecnologias

- React e TypeScript para a aplicação web.
- Node.js, Express e Socket.IO para o servidor local e eventos em tempo real.
- SQLite para contas, autenticação e metadados de campanhas.
- Vite para o ambiente de desenvolvimento.

## Estrutura do Projeto

    apps/
      web/       Aplicação React acessada pelo navegador
      server/    API e servidor local em tempo real
    docs/
      product/
      architecture/
      design/
      development/

O banco de dados local fica em data/nordemval.sqlite na raiz do repositório. As pastas das campanhas ficam nos locais escolhidos pelo Mestre e devem ser incluídas nos backups do computador anfitrião.

## Status do Desenvolvimento

**Implementação inicial.** A primeira versão inclui contas locais, presença em tempo real, criação de campanhas e convites. Fichas completas, biblioteca de conteúdo, inventário, mural de investigação e loja serão implementados gradualmente.

A interface atual é temporária e será substituída pelo design aprovado no Figma.

Consulte Desenvolvimento Local e Testes na LAN em docs/development/local-testing.pt-BR.md para ver as instruções de execução.
