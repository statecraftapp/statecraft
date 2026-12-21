## Update the server first, then each computer

Syncing pauses on each computer until it is updated. Files are not changed while syncing is paused.

- **Team servers:** back up, change the image tag from `:2` to `:3` and restart. Then update the Mac app or command line tool on each computer. [See the steps](https://github.com/statecraftapp/statecraft/blob/main/deploy/README.md#move-from-version-2-to-version-3).
- **Local mode:** the server and sync update together.
- **Open browser tabs:** reload them after the server is updated.

If an edit made during the upgrade is missing, look in **Frame history** in the app, then in the project's `_trash` folder.

To go back to version 2, restore the backup you took before the upgrade. Without a backup, some things fail in version 2. [See what to do first](https://github.com/statecraftapp/statecraft/blob/main/deploy/README.md#go-back-to-version-2).

## Deleted projects and frames go to Trash

- Deleting a project or frame moves it to Trash and removes its files from synced computers.
- Deleting a project folder or a frame's file does the same. The app shows a message with **Undo**.
- **Restore** brings back the project or frame and its files.
- **Delete for good** removes it everywhere. You cannot undo it.
- If a frame's code changed in a file and in the app, the newer change is kept. The other is in **Frame history**.
- If a name, size, transition or sticky note changed in both, the app's version is kept. The file's version is in `_status.md`.

## The template gallery is gone

Statecraft comes with Plain HTML only. To use other components, [import your own design system](https://github.com/statecraftapp/statecraft#build-a-design-system-with-your-own-bundler). Design systems that are already in your workspace stay, and projects that use them still work. If you uninstall one, you cannot add it again.

## Before you upgrade from version 1

This version starts with an empty database. It does not delete your version 1 data.

- **Design systems:** import them again.
- **Projects:** import each project folder from your sync folder. This brings its frames, transitions, sticky notes and comments. [See the steps](https://github.com/statecraftapp/statecraft#move-from-version-1).
- **Saved versions, images, frame positions, accounts and members:** these do not come across. To see them, go back to [version 1.1.2](https://github.com/statecraftapp/statecraft/releases/tag/v1.1.2).
- **Team servers:** [back up the data folder](https://github.com/statecraftapp/statecraft/blob/main/deploy/README.md) before you upgrade. Only projects that someone synced to their computer can be imported.

Version 2 projects carry over, so this does not affect upgrades from version 2.
