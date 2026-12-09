# Product Vision — Nordemval Companion

[English](vision.md) | [Português](vision.pt-BR.md)

## 1. Overview

Nordemval Companion is a web application designed to enhance the tabletop RPG experience by connecting Game Masters and players through campaign management, interactive investigations, and real-time communication.

The platform aims to provide a shared digital environment where players can interact with campaign content while Game Masters manage the world, distribute information, and oversee the campaign.

## 2. Target Users

### Game Masters
Users responsible for managing the campaign, organizing its content, controlling information distribution, and monitoring player activity.

### Players
Users who manage their characters, record discoveries, organize evidence, interact with campaign content, and participate in the shared narrative.

## 3. Core Features

### 3.1 Game Master Dashboard

- Monitor connected players and their current activities.
- Organize campaign information using folders and documents.
- Maintain a private content library containing images, letters, items, characters, locations, and other resources.
- Distribute content to individual players or the entire group.
- Access player notes and investigation boards according to the platform's permission rules.
- Manage shops, item availability, prices, and campaign economy.
- Maintain private notes and campaign secrets.

### 3.2 Player Dashboard

- View and manage digital character sheets.
- Record character history and personal journal entries.
- Manage inventory, equipment, and currency.
- Create visual investigation boards using text, images, documents, and connections.
- Organize discovered information and personal theories.
- Maintain personal notes about known characters and NPCs.
- Receive new content from the Game Master in real time.

### 3.3 Content Distribution

Game Masters should be able to select content from their private library and distribute it without modifying application code.

Supported content is expected to include documents, letters, images, characters, items, and other campaign resources.

Players should receive new content through real-time notifications and be able to access it later.

### 3.4 Interactive Investigation

Players will have a flexible visual workspace where they can:

- Add text cards and images.
- Arrange and move elements freely.
- Connect related information using visual lines.
- Create hypotheses and organize evidence.
- Save their workspace automatically.

### 3.5 Shop and Economy

The platform should support a campaign shop where Game Masters create and manage items.

Players can browse available items and purchase them using their character currency.

Purchases must update player inventories and currency consistently.

## 4. Product Principles

- Real-time synchronization between Game Masters and players.
- Responsive experience for desktop and mobile devices.
- Mobile-first design for players.
- Desktop-oriented management experience for Game Masters.
- Clear separation between private and shared information.
- Automatic saving and reliable data persistence.
- Secure access control and protection against unauthorized data access.
- Content management without requiring code changes.
- A distinctive visual identity based on the product's fantasy and investigative themes.

## 5. Platform Strategy

The first release will be a responsive browser application hosted on the Game Master's computer and accessed by other participants through the same local network (LAN).

Players will not need to install an application. The host computer must remain powered on while the group uses the platform. Access from outside the local network is out of scope for the first release.

The hosting and storage layers should remain isolated from the product's core features so that a remote deployment can be considered later without redesigning the entire application.

## 6. Development Priorities

The project will be developed incrementally.

Initial priorities:
1. User authentication and access permissions.
2. Game Master and player dashboards.
3. Campaign content library.
4. Content distribution and real-time notifications.
5. Character sheets and inventory management.
6. Interactive investigation boards.
7. Shop and campaign economy.

## 7. Project Scope

Nordemval Companion is primarily focused on narrative campaign management and player interaction.

A complete virtual tabletop with tactical battle maps, voice chat, and automated combat systems is not part of the initial development scope.

## 8. Project Status

This document describes the intended product vision. Architecture, implementation details, and individual features remain subject to evaluation during development.

**Status:** Early implementation
