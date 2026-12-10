# Manual security checklist

Automated integration tests cover the server-side rules that can run in CI. This checklist is for the parts that need two or more real browser sessions and a human review of the interface.

Use separate browser profiles or private windows so the accounts do not share cookies:

- **Mestre**: the campaign owner.
- **Jogador A**: a member of the campaign.
- **Jogador B**: a second member. Also keep one account outside the campaign, if available.

## Campaign boundaries

- [ ] Sign in as Jogador A and confirm only campaigns they joined appear.
- [ ] Copy a campaign ID from a different campaign and try its journal, library, investigation board, economy, NPCs, quests, and character endpoints from the browser's Network panel. Requests must be denied.
- [ ] Confirm a player cannot create invitations, delete a campaign, or modify master-only planning and session notes.
- [ ] Confirm a master account can manage only campaigns it owns.

## Private information

- [ ] Create a private journal entry as Jogador A. Confirm Jogador B cannot see it.
- [ ] Change the entry to visible to the Mestre. Confirm the Mestre can see it and Jogador B still cannot.
- [ ] Try editing and deleting another player's journal entry by reusing its ID. The server must reject both requests.
- [ ] Create private campaign notes as both players. Confirm each player sees only their own notes and the Mestre can see the campaign members' notes.
- [ ] Add private notes to a story arc and session plan as the Mestre. Confirm players cannot retrieve them, even by calling the endpoint directly.
- [ ] Create NPCs with access set to all players and selected players. Verify the list and notes match the intended audience.
- [ ] Copy a selected NPC's direct image URL and request it as a player outside the selected audience. The server must return a denial, even when that player originally uploaded the image.
- [ ] Repeat the direct-image check for a selected quest and a draft quest. Only players who can see the underlying resource may retrieve its image.
- [ ] Confirm a player can preview an image they just uploaded before attaching it, but loses access if the Mestre attaches it to a resource they cannot see.
- [ ] Confirm images explicitly shared through a general investigation card remain visible to campaign members.

## Library and investigation board

- [ ] Upload one private file, one file shared with selected players, and one file shared with everyone.
- [ ] Test the original download URL directly while signed in as a player who should not have access. A hidden item in the UI is not enough; the request itself must be denied.
- [ ] Remove a player's access to a selected file and retry its old download URL.
- [ ] Attach a file or journal source to the general investigation board only when you intend to share that information with the campaign.
- [ ] Verify personal boards are scoped to the selected player and a player cannot read another player's personal board by changing the player ID in the URL or query.
- [ ] Verify a player cannot edit or delete another player's general-board cards.

## Authentication input and caching

- [ ] Confirm registration and login responses include `Cache-Control: no-store`, including failed login and unauthenticated `/api/auth/me` responses.
- [ ] Confirm login rejects names longer than 32 characters and passwords outside the registered 8–128 character range.
- [ ] Confirm expired sessions are rejected and removed when next presented.
- [ ] Confirm the session cookie remains `HttpOnly` and `SameSite=Lax`; only enable `Secure` when serving the app over HTTPS.

## Request origin and sessions

- [ ] Confirm a state-changing request without an `Origin` header but with `Sec-Fetch-Site: cross-site` is rejected.
- [ ] Confirm ordinary actions still work when using the app through the LAN URL (for example, `http://<host-ip>:5173`).
- [ ] From a different website origin, try a state-changing API request with the browser. It should be rejected; the local Vite proxy must preserve the original Host header for same-origin actions.
- [ ] Confirm a cross-origin Socket.IO handshake is rejected.
- [ ] Sign the same account in on two devices/browser profiles. Log out from one. The other should remain signed in and connected.
- [ ] Restart the server. Confirm campaigns, journal entries, character sheets, notes, inventory and library items still exist.
- [ ] Restore a backup into a separate test copy before trusting it as the only recovery path.

## Backups and restoration

- [ ] Confirm players receive `403` from the backup list, manual-backup and restore endpoints.
- [ ] As the Mestre, create a manual backup and confirm it contains the SQLite snapshot and every campaign folder.
- [ ] Change a note and a campaign file after the backup, restore it, and confirm both return to the backed-up state.
- [ ] Confirm the pre-restore safety backup is listed after a successful restore.
- [ ] Confirm connected browser sessions reload after restoration and can sign in or reconnect normally.
- [ ] Copy the backup directory to a second physical device. Backups stored only on the host computer do not protect against loss of that disk.

## How to perform direct request checks

Open the browser developer tools, select **Network**, perform an action in the app, and inspect the corresponding `/api/...` request. Copy the request as cURL only into a local terminal you control; remove cookie values before sharing logs or screenshots. Never paste session cookies, passwords, or private campaign content into an issue or public report.

A request returning `401`, `403` or `404` can all be an acceptable denial depending on the endpoint. What matters is that the unauthorized account receives no protected data and cannot change it.
