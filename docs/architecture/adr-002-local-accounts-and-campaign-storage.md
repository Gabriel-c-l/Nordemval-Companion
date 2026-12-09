# ADR 002: Local Accounts and Campaign Storage

[English](adr-002-local-accounts-and-campaign-storage.md) | [Português](adr-002-local-accounts-and-campaign-storage.pt-BR.md)

- Status: Accepted
- Date: 2026-12-09

## Context

The initial LAN prototype used temporary names and in-memory presence. That does not support returning users, stable campaign ownership, invitations, or persistent campaign files.

## Decision

- The first account created on a local server is its Master account. Subsequent public registrations are player accounts.
- Accounts use a unique account name and password. Player accounts also provide a character name; the Master character name is optional. Email is not required.
- Passwords are stored as scrypt-derived hashes with individual salts.
- Browser authentication uses an HttpOnly cookie backed by a server-side SQLite session record.
- SQLite stores accounts, authentication sessions, campaigns, memberships, and invitations in the host's local data directory.
- When creating a campaign, the Master chooses a destination folder through the native Windows folder picker. The server creates a uniquely named child folder.
- Each campaign folder contains assets, documents, exports, and backups subfolders plus campaign.json.
- The campaign folder path is stored in the local SQLite database.
- The Master invites currently online player accounts to a campaign. The player must accept before becoming a campaign member.
- The interface shows campaign membership and pending invitations; the server rejects duplicate invitations.
- Each player has a separate note draft per campaign. Changes are sent to the Master in real time and retained in the local SQLite database.
- Only the Master can save notes to a file or configure per-campaign autosave (5, 10, or 20 minutes). The server autosave always updates `documents/notes.md` and writes only when notes changed since the previous save.
- The Master can delete a campaign after confirmation; deletion removes its metadata, memberships, invitations, and entire campaign folder.
- Unexpected socket disconnects are represented as reconnecting for a short grace period; authentication identity is independent of the socket connection.

## Consequences

- Accounts are local to each host server; they are not globally shared between different Master's PCs.
- The first account must be created by the person administering the server.
- The local database and every selected campaign folder must be included in backups.
- Note drafts are kept in SQLite; `documents/notes.md` is a consolidated copy produced by the Master's manual or automatic save.
- Deleting a campaign permanently removes its folder and the files inside it.
- The native folder picker is implemented for Windows in this version.
- The prototype uses HTTP on a trusted LAN. HTTPS is required before use on untrusted networks or remote exposure.
- Account roles are simple for this first version. Delegated or multiple Masters can be added with an explicit invitation/permission model later.
