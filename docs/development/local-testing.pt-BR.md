# Desenvolvimento Local e Testes na LAN

[English](local-testing.md) | [Português](local-testing.pt-BR.md)

## Requisitos

- Node.js 22.12 ou superior.
- npm 10 ou superior.
- Windows no computador anfitrião para o seletor nativo de pastas nesta versão.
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

1. No painel do Mestre, informe o nome da campanha e clique em Criar.
2. O servidor abre o seletor nativo de pastas do Windows no computador anfitrião.
3. Escolha a pasta onde deseja armazenar a campanha. O Nordemval cria dentro dela uma pasta com o nome da campanha e um sufixo único.
4. Dentro da campanha são criadas as subpastas assets, documents, exports e backups, além do arquivo campaign.json.
5. Se cancelar o seletor, a campanha não será criada.
6. Jogadores conectados aparecem na lista do Mestre.
7. Escolha uma campanha e envie o convite. Jogadores que já participam ou já têm convite pendente aparecem com o botão desabilitado.
8. O jogador aceita ou recusa o convite no próprio painel. Ao aceitar, a campanha aparece em sua lista.

## Anotações e exclusão de campanhas

1. Entre como jogador e abra uma campanha da sua lista.
2. Escreva no campo de anotação e confirme, em outra janela/dispositivo conectado como Mestre, que o texto aparece enquanto é digitado.
3. Entre como outro jogador e escreva uma anotação; ela deve aparecer em um bloco separado, sem substituir a anotação do primeiro jogador.
4. Como jogador, confirme que não há botão de salvar nem controle de intervalo.
5. Como Mestre, abra a campanha e teste o salvamento manual. O arquivo deve ser criado em `documents/notes.md`.
6. Altere o intervalo de autosave para 5, 10 ou 20 minutos. A preferência deve continuar selecionada ao reabrir a campanha.
7. Faça uma alteração e aguarde o intervalo escolhido. O mesmo `notes.md` deve ser atualizado, sem arquivos extras ou cópias numeradas.
8. Como Mestre, clique em Excluir e cancele a confirmação: a campanha e a pasta devem permanecer.
9. Repita a exclusão e confirme: a campanha deve sumir dos painéis dos participantes e sua pasta inteira deve ser removida.

## Armazenamento local

Por padrão, a base de contas e metadados fica em data/nordemval.sqlite na raiz do repositório. Cada campanha fica na pasta escolhida pelo Mestre. O caminho selecionado é armazenado no banco de dados local.

A pasta data/ é ignorada pelo Git. Faça backup do banco de dados e de todas as pastas de campanha para preservar as contas e campanhas. É possível definir outro local para o banco de dados com a variável de ambiente NORDEMVAL_DATA_DIR.

Campanhas criadas por versões anteriores podem continuar na pasta data/campaigns/<campaign-id>; novas campanhas usam a pasta escolhida no seletor.

## Limitações e segurança

- O computador Mestre precisa permanecer ligado e com o servidor em execução.
- Todos os participantes devem conseguir acessar o computador pela rede local.
- O primeiro protótipo suporta uma conta Mestre por servidor; os cadastros seguintes são de jogadores.
- As senhas são derivadas com scrypt e nunca são armazenadas em texto puro. A autenticação do navegador usa cookies HttpOnly.
- O seletor nativo de pastas desta versão é implementado para Windows. Outros sistemas operacionais precisam de um seletor específico antes de serem usados como host.
- O servidor usa HTTP na LAN de desenvolvimento; não use redes públicas ou não confiáveis para dados sensíveis. HTTPS será necessário antes de qualquer exposição fora de uma rede confiável.
- A presença em tempo real é mantida em memória. Se a conexão cair, o participante permanece como reconectando por até dois minutos e volta automaticamente quando o navegador se reconectar.
- O servidor não consegue impedir que o sistema operacional suspenda a conexão durante o standby do celular; ele recupera a sessão quando o navegador retorna.
