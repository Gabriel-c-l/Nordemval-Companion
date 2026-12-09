# Local Development and LAN Testing

[English](local-testing.md) | [Português](local-testing.pt-BR.md)

## Requirements

- Node.js 22.12 or newer.
- npm 10 or newer.
- Windows on the host computer for the native folder picker in this version.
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

1. Enter a campaign name in the Master panel and click Create.
2. The server opens the native Windows folder picker on the host computer.
3. Choose the parent folder where the campaign should be stored. Nordemval creates a uniquely named campaign folder inside it.
4. Each campaign folder contains assets, documents, exports, and backups subfolders plus campaign.json.
5. Cancelling the folder picker cancels campaign creation.
6. Online players appear in the Master's list.
7. Select a campaign and send the invitation. Players who already joined or have a pending invitation are shown with the invite button disabled.
8. The player accepts or declines from their panel. Accepted campaigns appear in their campaign list.

## Campaign notes and deletion

1. Sign in as a player and open a campaign from the campaign list.
2. Type in the note field. In another window/device signed in as the Master, verify that the text appears while the player types.
3. Sign in as another player and write a note. It should appear in a separate block without replacing the first player's note.
4. As a player, verify there is no save button or autosave interval control.
5. As the Master, open the campaign and test manual save. The file should be created at `documents/notes.md`.
6. Change the autosave interval to 5, 10, or 20 minutes. The preference should remain selected after reopening the campaign.
7. Make a change and wait for the selected interval. The same `notes.md` should be updated without extra or numbered copies.
8. As the Master, click Delete and cancel the confirmation: the campaign and folder must remain.
9. Repeat deletion and confirm: the campaign should disappear from participants' panels and its entire folder should be removed.

## Local storage

By default, account and campaign metadata are stored in data/nordemval.sqlite at the repository root. Each campaign's files live in the folder selected by the Master. The selected path is stored in the local database.

The data/ folder is ignored by Git. Back up the database and every campaign folder to preserve accounts and campaigns. Set NORDEMVAL_DATA_DIR to use a different database directory.

Campaigns created by earlier versions may remain under data/campaigns/<campaign-id>; new campaigns use the folder selected in the native picker.

## Limitations and security

- The Master's computer must remain powered on with the server running.
- All participants must be able to reach the host over the local network.
- The first prototype supports one Master account per server; subsequent registrations are player accounts.
- Passwords are scrypt-derived and never stored in plaintext. Browser authentication uses HttpOnly cookies.
- The native folder picker is implemented for Windows in this version. Other host operating systems need their own native picker before use.
- The development LAN server uses HTTP; do not use untrusted or public networks for sensitive data. HTTPS is required before exposing the service beyond a trusted network.
- Real-time presence is held in memory. After a connection drops, a participant stays in reconnecting state for up to two minutes and returns automatically when the browser reconnects.
- The server cannot prevent the phone OS from suspending a connection during standby; it restores the session when the browser resumes.
