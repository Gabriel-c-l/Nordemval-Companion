# Nordemval Companion

[English](README.md) | [Português](README.pt-BR.md)

**A browser-based workspace for tabletop RPG campaigns.**

Nordemval Companion connects Game Masters and players through campaign management, shared investigations, and real-time communication.

## Current Platform

The first version runs on the Game Master's computer and is accessed through a web browser on the same local network (LAN). Players do not need to install an application or create a paid hosting account.

The host computer must remain on while the group is using the platform. Internet access from outside the local network is not part of the first release.

## Planned Product Areas

### Game Master
- Monitor connected players and their current activities.
- Organize campaign content in a private library.
- Distribute documents, images, letters, characters, and items to selected players.
- Maintain private notes and campaign secrets.
- Review player notes and investigation boards according to permissions.
- Manage the campaign shop and economy.

### Players
- View and update digital character sheets.
- Write character stories and personal journals.
- Manage inventory and currency.
- Build visual investigation boards with text, images, documents, and connections.
- Keep personal notes about discovered characters.
- Receive content from the Game Master in real time.

## Technology

The initial implementation uses:
- React and TypeScript for the web client.
- Node.js, Express, and Socket.IO for the local server and real-time events.
- Vite for the development environment.

Persistent storage, access control, and collaborative editing will be added in later implementation steps.

## Project Structure

```text
apps/
  web/       React browser client
  server/    Local API and real-time server
packages/
  shared/    Shared types and utilities (planned)
docs/
  product/
  architecture/
  design/
  development/
```

## Development Status

**Early implementation.** The current branch contains the first local real-time presence prototype. The test interface is intentionally basic and temporary; the final visual design will be implemented from the Figma work.

See [Local Development and LAN Testing](docs/development/local-testing.md) for setup instructions.

## Design Direction

The visual design is being developed separately in Figma. The application structure and functionality will be implemented incrementally, then aligned with the approved design.

## Author

A personal software engineering project inspired by the Nordemval tabletop RPG campaign.
