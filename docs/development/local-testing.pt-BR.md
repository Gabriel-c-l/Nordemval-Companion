# Desenvolvimento Local e Testes na LAN

[English](local-testing.md) | [Português](local-testing.pt-BR.md)

## Requisitos

- Node.js 22.12 ou superior.
- npm 10 ou superior.
- Dispositivos conectados à mesma rede Wi-Fi ou LAN cabeada.

## Instalar dependências e iniciar

Na pasta raiz do repositório, abra o PowerShell e execute:

    npm install
    npm run dev

A aplicação web ficará disponível em http://localhost:5173. A API e o Socket.IO serão executados na porta 3001.

## Primeiro acesso ao servidor

1. Abra o site no computador que hospedará as campanhas.
2. Crie a primeira conta. Ela será a conta Mestre do servidor.
3. Informe um nome de conta e uma senha com pelo menos 8 caracteres. O nome do personagem é opcional para o Mestre.
4. Compartilhe o endereço LAN do computador com os jogadores.
5. Cada jogador cria uma conta com nome de conta, nome do personagem e senha.
6. Depois que a conta Mestre existe, novos cadastros são contas de jogadores.
7. Os jogadores que fizerem login aparecem na lista de usuários online do Mestre.

Não é necessário e-mail. Os nomes de conta são únicos dentro daquele servidor local.

## Criar uma campanha e convidar jogadores

1. No painel do Mestre, crie uma campanha.
2. O servidor cria uma pasta própria em data/campaigns/<campaign-id>.
3. A pasta começa com subpastas para assets, documents, exports e backups.
4. Jogadores conectados aparecem na lista do Mestre.
5. Escolha uma campanha e envie o convite.
6. O jogador aceita ou recusa no próprio painel. Ao aceitar, a campanha aparece em sua lista.

## Armazenamento local

Por padrão, os dados ficam na pasta data/ na raiz do repositório:

- data/nordemval.sqlite: contas, sessões de login, campanhas, membros e convites.
- data/campaigns/<campaign-id>/: arquivos e dados de cada campanha.

A pasta data/ é ignorada pelo Git. Faça backup dela para preservar contas e campanhas. É possível definir outro local com a variável de ambiente NORDEMVAL_DATA_DIR.

## Limitações e segurança

- O computador Mestre precisa permanecer ligado e com o servidor em execução.
- Todos os participantes devem conseguir acessar o computador pela rede local.
- O primeiro protótipo suporta uma conta Mestre por servidor; os cadastros seguintes são de jogadores.
- As senhas são derivadas com scrypt e nunca são armazenadas em texto puro. A autenticação do navegador usa cookies HttpOnly.
- O servidor usa HTTP na LAN de desenvolvimento; não use redes públicas ou não confiáveis para dados sensíveis. HTTPS será necessário antes de qualquer exposição fora de uma rede confiável.
- A presença em tempo real é mantida em memória. Se a conexão cair, o participante permanece como reconectando por até dois minutos e volta automaticamente quando o navegador se reconectar.
- O servidor não consegue impedir que o sistema operacional suspenda a conexão durante o standby do celular; ele recupera a sessão quando o navegador retorna.
