# ADR 002: Contas Locais e Armazenamento de Campanhas

[English](adr-002-local-accounts-and-campaign-storage.md) | [Português](adr-002-local-accounts-and-campaign-storage.pt-BR.md)

- Status: Aceito
- Data: 2026-12-09

## Contexto

O protótipo inicial na LAN usava nomes temporários e presença mantida somente em memória. Isso não permite reconhecer usuários que retornam, manter a propriedade das campanhas, enviar convites ou preservar arquivos das campanhas.

## Decisão

- A primeira conta criada em um servidor local é a conta Mestre. Os cadastros públicos seguintes são contas de jogadores.
- As contas usam nome único e senha. Contas de jogadores também informam o nome do personagem; para o Mestre, esse campo é opcional. Não é necessário e-mail.
- As senhas são armazenadas como hashes derivados com scrypt e salts individuais.
- A autenticação do navegador usa um cookie HttpOnly associado a uma sessão armazenada no SQLite.
- O SQLite armazena contas, sessões, campanhas, participantes e convites na pasta local de dados do computador anfitrião.
- Ao criar uma campanha, o Mestre escolhe uma pasta de destino no seletor nativo do Windows. O servidor cria uma subpasta exclusiva com nome legível e sufixo único.
- Cada campanha possui subpastas para assets, documentos, exportações e backups, além de um arquivo campaign.json.
- O caminho da pasta de cada campanha é armazenado no SQLite local.
- O Mestre convida contas de jogadores que estejam online. O jogador precisa aceitar antes de se tornar membro da campanha.
- A interface mostra membros e convites pendentes por campanha; o servidor rejeita convites duplicados.
- Cada jogador possui um rascunho de anotação separado por campanha. As alterações são enviadas em tempo real ao Mestre e mantidas no SQLite local.
- Somente o Mestre pode salvar as anotações em arquivo ou configurar o autosave por campanha (5, 10 ou 20 minutos). O autosave do servidor atualiza sempre `documents/notes.md` e só grava quando há alterações desde o último salvamento.
- O Mestre pode excluir uma campanha após confirmação; a exclusão remove os metadados, vínculos, convites e a pasta completa da campanha.
- Quedas inesperadas do Socket.IO são representadas como reconexão durante um período curto de tolerância; a identidade da conta não depende da conexão em tempo real.

## Consequências

- As contas são locais a cada servidor anfitrião; não são compartilhadas globalmente entre computadores de Mestres diferentes.
- A primeira conta deve ser criada pela pessoa que administra o servidor.
- O banco de dados local e todas as pastas escolhidas para campanhas precisam entrar nos backups.
- Os rascunhos de anotações ficam no SQLite; o arquivo `documents/notes.md` é uma cópia consolidada gerada pelo salvamento manual ou automático do Mestre.
- Excluir uma campanha apaga permanentemente sua pasta e os arquivos contidos nela.
- O seletor nativo de pastas está implementado para Windows nesta versão.
- O protótipo usa HTTP em uma LAN confiável. HTTPS será necessário antes de usar redes não confiáveis ou permitir acesso remoto.
- Os papéis de conta são simples nesta primeira versão. Outros Mestres e permissões delegadas poderão ser adicionados depois por meio de convites e regras explícitas.
