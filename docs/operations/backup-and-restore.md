# Backup and restore

Nordemval Companion stores campaign state in SQLite and campaign assets in folders chosen when a campaign is created. A complete backup needs **both** the database and every campaign folder referenced by it.

## Built-in backup manager

The Mestre can open **Backups e restauração** from the server's home screen.

- **Create backup now** creates a manual backup of the SQLite database and all campaign folders.
- The server also creates an automatic backup while it is running. The default interval is 24 hours.
- The backup list identifies manual, automatic and pre-restore safety backups.
- Restore is available only to the Mestre. Before changing anything, the server creates a safety backup of the current state.
- The database snapshot is checked for SQLite integrity and foreign-key problems. Restoration is refused when the snapshot schema does not match the running version.
- Campaign folders are staged and swapped into place; the database restore runs in a transaction. After a successful restore, connected browsers reload their sessions.

By default, backups are stored in \`data/backups\`. When \`NORDEMVAL_DATA_DIR\` is set, the backup directory is \`<NORDEMVAL_DATA_DIR>/backups\`.

Optional environment variables:

| Variable | Default | Purpose |
|---|---:|---|
| \`NORDEMVAL_BACKUP_INTERVAL_HOURS\` | \`24\` | Automatic backup interval (1–168 hours). |
| \`NORDEMVAL_BACKUP_RETENTION\` | \`14\` | Number of automatic backups to keep (1–90). |

The server keeps the latest 10 manual backups and five pre-restore safety backups. Automatic backups run only while the server process is running.

## What each backup contains

1. A consistent SQLite snapshot of \`data/nordemval.sqlite\` (or the database configured by \`NORDEMVAL_DATA_DIR\`).
2. Every campaign folder referenced by the \`storage_path\` column in the \`campaigns\` table. These folders contain images, library files, documents and campaign metadata. A campaign with an empty \`storage_path\` uses \`data/campaigns/<campaign-id>\`.
3. A versioned manifest that identifies the snapshot, campaign folders and database schema signature.

A backup is stored on the host computer. It is not an off-device copy and does not protect against loss or failure of the host disk.

## Protect the backups

Periodically copy the entire backups directory to a second physical device or other secure location. Keep at least one copy outside the computer hosting the campaign. Do not share the backup directory over the LAN: it contains account credentials in hashed form, sessions, campaign secrets and private player content.

## Safe manual copy

The built-in service takes consistent snapshots while the server is running. For an additional full offline copy of the entire data directory:

1. Close the app and wait for both the web and server processes to stop.
2. Copy the whole configured data directory to a dated location on another device.
3. Also copy campaign folders whose \`storage_path\` points outside the data directory.
4. Keep more than one dated copy; do not overwrite the only known-good backup.
5. Restart the app and confirm it opens normally.

Stopping the server before copying the complete data directory avoids copying an incomplete SQLite WAL state.

## Restore

1. Open the backup manager as the Mestre.
2. Choose the backup and confirm restoration. The current state is preserved in a pre-restore backup before replacement begins.
3. The server checks the SQLite snapshot and campaign-folder manifest, then restores both database and files.
4. Connected browsers reload after a successful restore.
5. Verify campaigns, characters, journal entries, library downloads, images, inventory and investigation boards.
6. Keep the safety backup until the restored campaign has been checked.

The built-in restore requires the backup's schema to match the running application version. Restore the backup using the same version of Nordemval that created it, then apply application updates separately.

## Recommended habit

Create a backup before a major session or campaign edit and keep an off-device copy after important sessions. Periodically test restoration with a separate copy of your campaign data rather than experimenting on the only live copy.
