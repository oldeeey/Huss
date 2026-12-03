# Huss

Pose and render League of Legends and Deadlock custom skins into pictures, videos and YouTube thumbnails, without opening the game.

## Download

Get **Huss-Setup.exe** from the [Releases](https://github.com/oldeeey/Huss/releases) page and run it.

The installer is not code-signed yet, so Windows SmartScreen may say "Windows protected your PC". Click **More info**, then **Run anyway**.

From 1.1.0 on, Huss updates itself: a new version downloads in the background and a **Restart to update** button shows up in the title bar. Click the version number next to the name to see what changed.

## What it does

- **Open a skin:** drop a `.fantome`, `.modpkg` or `.zip` (League) or a Deadlock `.vpk` mod onto the window.
- **Picture:** pose the character, frame the camera, light it and export a transparent PNG.
- **Thumbnail:** put the character into the thumbnail template. You can move and style the titles, the character and the shape behind it, then save a PNG.
- **Video:** animations and map scenes, sent to After Effects. This mode only shows up on a PC that has After Effects and the Spotlight template (see below).

## Requirements

- Windows 10 or 11, 64-bit.
- Video mode needs Adobe After Effects and [ffmpeg](https://ffmpeg.org) (`winget install ffmpeg`).

### Templates folder (Video mode)

Huss looks for the After Effects templates (`Spotlight Template`, `Deadlock Template`, `Tools\Ability Bar`) in:

```
%APPDATA%\SkinShot Studio\Templates
```

To use a different folder, create `%APPDATA%\SkinShot Studio\paths.json`:

```json
{ "templates": "D:\\Path\\To\\Templates" }
```

## Run from source

```
npm install
npm run get-s2v     # downloads the Source 2 decoder used for Deadlock skins (too big for the repo)
npm start
```

To build the installer, run `npm run dist`; the result goes to `dist\`. NSIS fails on very long folder paths, so build from a short path such as `C:\huss`.

### Releasing an update

1. Raise `version` in `package.json`.
2. Add an entry for it at the top of `public/changelog.json`. It becomes the release notes and the app's What's new card.
3. Commit and push, then run `npm run release`. It builds the installer and publishes a GitHub release with `latest.yml`, which installed copies check every few hours.

## Credits

- [three.js](https://threejs.org) (MIT)
- [ag-psd](https://github.com/Agamnentzar/ag-psd) (MIT)
- [fzstd](https://github.com/101arrowz/fzstd) (MIT)
- [ValveResourceFormat / Source 2 Viewer](https://github.com/ValveResourceFormat/ValveResourceFormat) (MIT), for Deadlock skins
- [Hugeicons](https://hugeicons.com) free icons (MIT)

## License

MIT. See [LICENSE](LICENSE).

League of Legends and Deadlock belong to Riot Games and Valve. Huss is not affiliated with or endorsed by either.
