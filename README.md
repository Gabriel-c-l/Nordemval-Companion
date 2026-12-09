# Nordemval Companion

[English](README.md) | [Português](README.pt-BR.md)

**A browser-based tabletop RPG campaign management platform.**

Nordemval Companion connects Game Masters and players through campaign management, shared investigations, and real-time communication.

## Initial Platform

The first release runs on the Game Master's computer and is accessed through a browser on the same local network (LAN). Players do not need to install an app or pay for hosting.

The host computer must remain powered on while the group uses the platform. Internet access from outside the LAN is out of scope for the first release.

## Accounts and Campaigns

- The first account created on the server is the Master account.
- Subsequent registrations are player accounts.
- Each account uses a name and password; player accounts also provide a character name. No email is required.
- When creating a campaign, the Master chooses a destination folder in a Windows dialog; Nordemval creates a dedicated campaign folder there.
- Online players on the local network can receive invitations from the Master and must accept them.
- Accounts, sessions, campaigns, memberships, and invitations are stored in SQLite under the local data/ directory.

## Planned Areas

### Game Master

- Monitor connected players and their current activities.
- Create campaigns and invite online players.
- Organize campaign content in a private library.
- Distribute documents, images, letters, characters, and items to selected players.
- Maintain private notes and campaign secrets.
- Review player notes and investigation boards according to permissions.
- Manage the campaign shop and economy.

### Players

- Join campaigns through invitations.
- View and update digital character sheets.
- Write character histories and journals.
- Manage inventory and currency.
- Create visual investigation boards with text, images, documents, and connections.
- Maintain personal notes about discovered characters.
- Receive content from the Game Master in real time.

## Technology

- React and TypeScript for the web application.
- Node.js, Express, and Socket.IO for the local server and real-time events.
- SQLite for accounts, authentication, and campaign metadata.
- Vite for the development environment.

## Project Structure

    apps/
      web/       React browser application
      server/    Local API and real-time server
    docs/
      product/
      architecture/
      design/
      development/

The local database is stored at data/nordemval.sqlite under the repository root. Campaign folders live in the locations selected by the Master and should be included in host-computer backups.

## Development Status

**Early implementation.** The first version includes local accounts, real-time presence, campaign creation, and invitations. Full character sheets, content library, inventory, investigation boards, and shop will be developed incrementally.

The current interface is temporary and will be replaced with the approved Figma design.

See docs/development/local-testing.md for setup instructions.
