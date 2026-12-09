# ADR 001: Hospedagem na Rede Local

[English](adr-001-local-network-hosting.md) | [Português](adr-001-local-network-hosting.pt-BR.md)

- Status: Aceita
- Data: 2026-12-09

## Contexto

A primeira versão precisa funcionar sem hospedagem paga e sem exigir que os jogadores instalem um aplicativo. O computador do mestre hospedará a aplicação, e os demais dispositivos acessarão o sistema pelo navegador, conectados à mesma rede local.

## Decisão

- Executar a aplicação web e a API no computador do mestre.
- Disponibilizar os serviços de desenvolvimento na interface de rede local.
- Permitir que os jogadores acessem a aplicação pelo endereço IP local do computador anfitrião.
- Utilizar HTTP no ambiente inicial de testes em uma rede local confiável.
- Utilizar Socket.IO para eventos de sessão e presença em tempo real.
- Manter as interfaces da aplicação independentes do ambiente de hospedagem para que uma hospedagem remota possa ser avaliada futuramente sem reescrever o produto.

## Consequências

- O computador do mestre precisa permanecer ligado e com o servidor em execução.
- Todos os participantes precisam estar conectados à mesma rede local.
- O roteador precisa permitir a comunicação entre os dispositivos da rede.
- O firewall do computador anfitrião precisa permitir as portas do servidor de desenvolvimento.
- Acesso pela rede local não é o mesmo que acesso pela internet; jogadores fora da LAN não conseguirão conectar nesta primeira fase.
- O primeiro protótipo mantém a presença somente na memória do servidor. Reiniciar o servidor limpa a lista de participantes conectados. Os dados persistentes da campanha serão adicionados separadamente.

## Observações de segurança

Esta configuração é para desenvolvimento, não representa um modelo de segurança para produção. Antes de utilizar dados sensíveis da campanha ou expor o serviço além de uma LAN confiável, será necessário implementar autenticação, autorização, validação de entradas, gerenciamento seguro de sessões, backups e uma estratégia adequada de HTTPS/acesso à rede.
