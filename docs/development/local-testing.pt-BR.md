# Desenvolvimento Local e Testes na LAN

[English](local-testing.md) | [Português](local-testing.pt-BR.md)

## Requisitos

- Node.js 22.12 ou superior (Node.js 26 LTS também é compatível).
- npm 10 ou superior.
- Dispositivos conectados à mesma rede Wi-Fi ou LAN cabeada.

## Instalar dependências

Na pasta raiz do repositório, abra o PowerShell e execute:

```powershell
npm install
```

## Iniciar o ambiente de desenvolvimento

```powershell
npm run dev
```

A aplicação web ficará disponível em `http://localhost:5173` no computador anfitrião. A API e o servidor Socket.IO serão executados na porta `3001`.

## Abrir em um celular

1. Descubra o endereço IPv4 local do computador anfitrião.
   - No Windows, execute `ipconfig` no PowerShell e procure o endereço IPv4 do adaptador Wi-Fi ou Ethernet que está em uso.
2. Mantenha o servidor de desenvolvimento em execução.
3. No celular conectado à mesma rede, abra `http://IP-LOCAL-DO-PC:5173`, substituindo o texto de exemplo pelo endereço real do computador.
4. Caso a página não abra, verifique o Firewall do Windows e confirme que o roteador não está isolando os dispositivos Wi-Fi uns dos outros.

## Primeiro teste

1. Abra a página no computador anfitrião e entre como mestre.
2. Abra o mesmo endereço em outro dispositivo e entre como jogador.
3. Altere a atividade do jogador e verifique se a lista de participantes é atualizada nos dois dispositivos.
4. Feche a aba do navegador e verifique se o participante desaparece da lista.

## Limitações atuais

- A presença existe somente na memória do servidor e é apagada quando ele reinicia.
- Ainda não existe autenticação de usuários nem um modelo de permissões por campanha.
- Ainda não existe biblioteca persistente de conteúdo, ficha de personagem, inventário ou mural de investigação.
- O seletor de atividade apenas simula a atividade; funcionalidades futuras atualizarão esse estado automaticamente.
- A interface atual é temporária e será substituída pelo design aprovado no Figma.
