# Backup and restore

Nordemval Companion stores campaign state in SQLite and campaign assets in folders chosen when a campaign is created. A usable backup needs **both** the database and every campaign folder referenced by it.

## What to back up

1. The database file: `data/nordemval.sqlite` (or the path configured by `NORDEMVAL_DATA_DIR`).
2. Every campaign folder referenced by the `storage_path` column in the `campaigns` table. These folders contain assets, library files, documents and campaign metadata. A campaign with an empty `storage_path` uses the default folder under `data/campaigns/<campaign-id>`.
3. Keep the backup somewhere outside the project folder and, ideally, on a second physical device.

## Safe manual backup

The simplest safe approach for this local app is:

1. Close the app and wait for both the web and server processes to stop.
2. Copy the entire configured data directory, including the SQLite database and its campaign folders, to a dated backup location.
3. Also copy any campaign folders whose `storage_path` points outside the data directory.
4. Keep more than one dated backup. Do not overwrite the only known-good copy.
5. Restart the app and confirm it opens normally.

Stopping the server before copying avoids making a partial copy of a live SQLite database while SQLite may still be writing to its WAL journal. Do not back up only the main `.sqlite` file while the server is active.

## Restore

1. Stop the app completely.
2. Preserve the current data directory as a separate copy before restoring anything.
3. Restore the database and the matching campaign folders from the same backup date.
4. Restore external campaign folders to their original paths. If a folder was moved, the campaign's `storage_path` must point to its new location.
5. Start the app and verify that campaigns, characters, journal entries, library downloads and investigation-board images load.
6. Keep the pre-restore copy until the restored campaign has been checked.

## Recommended habit

Back up before installing updates or making large campaign edits, and after important sessions. Periodically test the restore process using a separate copy of the data rather than experimenting on the live campaign.

This is a practical local backup procedure, not an automated backup system. The server does not currently create or verify off-device backups for you.
