# ADR 001: Local Network Hosting

[English](adr-001-local-network-hosting.md) | [Português](adr-001-local-network-hosting.pt-BR.md)

- Status: Accepted
- Date: 2026-12-09

## Context

The first release must be usable without paid hosting and without requiring players to install a native application. The Game Master's computer will host the application, and other devices will connect through a web browser on the same local network.

## Decision

- Run the web application and API on the Game Master's computer.
- Bind development services to the local network interface.
- Let players access the application through the host computer's LAN IP address.
- Use HTTP for the initial trusted home/LAN test environment.
- Use Socket.IO for real-time session events and presence.
- Keep application interfaces independent from the hosting environment so remote hosting can be evaluated later without rewriting the product.

## Consequences

- The host computer must remain powered on and the server process must remain running.
- All participants must be connected to the same local network.
- The router must allow devices on the network to communicate with one another.
- The host computer's firewall must allow the development server ports.
- Local network access is not the same as internet access; players outside the LAN cannot connect in this first phase.
- The first prototype stores presence in server memory only. A server restart clears connected presence. Persistent campaign data will be added separately.

## Security notes

This is a development setup, not a production security model. Before using real sensitive campaign data or exposing the service beyond a trusted LAN, add authentication, authorization, input validation, secure session handling, backups, and an appropriate HTTPS/network access strategy.
