# Local Development and LAN Testing

[English](local-testing.md) | [Português](local-testing.pt-BR.md)

## Requirements

- Node.js 22.12 or later (Node.js 26 LTS is also supported).
- npm 10 or later.
- Devices connected to the same Wi-Fi or wired LAN.

## Install dependencies

From the repository root:

```bash
npm install
```

## Start the development environment

```bash
npm run dev
```

The web client is available at `http://localhost:5173` on the host computer. The API and Socket.IO server run on port `3001`.

## Open it on a phone

1. Find the host computer's local IPv4 address.
   - Windows: run `ipconfig` in PowerShell and look for the IPv4 address of the active Wi-Fi or Ethernet adapter.
2. Keep the development server running.
3. On a phone connected to the same network, open `http://HOST-LAN-IP:5173`, replacing the placeholder with the host computer's actual address.
4. If the page does not load, check the Windows firewall and make sure the router does not isolate wireless clients from one another.

## First test

1. Open the page on the host computer and join as the Game Master.
2. Open the same URL on another device and join as a player.
3. Change the player's activity and verify that the participant list updates on both devices.
4. Close the browser tab and verify that the participant disappears.

## Current limitations

- Presence exists only in server memory and is cleared when the server restarts.
- There is no user authentication or campaign permission model yet.
- There is no persistent content library, character sheet, inventory, or investigation board yet.
- The activity selector simulates activity; later features will set activity automatically.
- The current interface is intentionally temporary and will be replaced using the approved Figma design.
