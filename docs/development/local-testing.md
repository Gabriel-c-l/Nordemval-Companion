# Local Development and LAN Testing

[English](local-testing.md) | [Português](local-testing.pt-BR.md)

## Requirements

- Node.js 22.12 or newer.
- npm 10 or newer.
- Devices connected to the same Wi-Fi or wired LAN.

## Install and start

From the repository root, open PowerShell and run:

    npm install
    npm run dev

The web application is available at http://localhost:5173. The API and Socket.IO server run on port 3001.

## First server setup

1. Open the site on the computer that will host the campaigns.
2. Create the first account. It becomes the server's Master account.
3. Enter an account name and a password with at least 8 characters. The Master's character name is optional.
4. Share the host computer's LAN address with players.
5. Each player creates an account using an account name, character name, and password.
6. Once the Master account exists, new registrations are player accounts.
7. Players who log in appear in the Master's online-user list.

No email is required. Account names are unique within that local server.

## Create a campaign and invite players

1. Create a campaign from the Master panel.
2. The server creates a dedicated folder at data/campaigns/<campaign-id>.
3. Initial subfolders are assets, documents, exports, and backups.
4. Online players appear in the Master's list.
5. Select a campaign and send an invitation.
6. The player accepts or declines from their panel. Accepted campaigns appear in their campaign list.

## Local storage

By default, data is stored in the repository root's data/ folder:

- data/nordemval.sqlite: accounts, login sessions, campaigns, memberships, and invitations.
- data/campaigns/<campaign-id>/: each campaign's files and data.

The data/ folder is ignored by Git. Back it up to preserve accounts and campaigns. Set NORDEMVAL_DATA_DIR to use a different location.

## Limitations and security

- The Master's computer must remain powered on with the server running.
- All participants must be able to reach the host over the local network.
- The first prototype supports one Master account per server; subsequent registrations are player accounts.
- Passwords are scrypt-derived and never stored in plaintext. Browser authentication uses HttpOnly cookies.
- The development LAN server uses HTTP; do not use untrusted or public networks for sensitive data. HTTPS is required before exposing the service beyond a trusted network.
- Real-time presence is held in memory. After a connection drops, a participant stays in reconnecting state for up to two minutes and returns automatically when the browser reconnects.
- The server cannot prevent the phone OS from suspending a connection during standby; it restores the session when the browser resumes.
