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
- Each campaign has a separate directory under data/campaigns/, with initial subdirectories for assets, documents, exports, and backups.
- The Master invites currently online player accounts to a campaign. The player must accept before becoming a campaign member.
- Unexpected socket disconnects are represented as reconnecting for a short grace period; authentication identity is independent of the socket connection.

## Consequences

- Accounts are local to each host server; they are not globally shared between different Masters' computers.
- The first account must be created by the person administering the server.
- The host's data/ directory must be backed up to preserve accounts and campaigns.
- The prototype uses HTTP on a trusted LAN. HTTPS is required before use on untrusted networks or remote exposure.
- Account roles are simple for this first version. Delegated or multiple Masters can be added with an explicit invitation/permission model later.
