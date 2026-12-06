# kapsikkum apps

An F-Droid repository, a SideStore/AltStore source and a Flatpak repository for kapsikkum's apps, hosted on GitHub
Pages at https://kapsikkum.github.io/apps/.

| | URL |
| --- | --- |
| F-Droid / Droid-ify / Neo Store | `https://kapsikkum.github.io/apps/fdroid/repo` |
| Obtainium | no repository needed: add the app's GitHub repo, or use the links on the [landing page](https://kapsikkum.github.io/apps/). Pick the `arm64` APK for Mudrix. |
| SideStore / AltStore | `https://kapsikkum.github.io/apps/sidestore.json` |
| Flatpak | `https://kapsikkum.github.io/apps/flatpak/kapsikkum-apps.flatpakrepo` |

Scan with F-Droid to add the repository (the code includes its key fingerprint):

<img src="fdroid-qr.svg" width="200" alt="QR code that adds the F-Droid repository">

Fingerprint: `E1329DD0AC232D12B7506064218F908906A4ED23BB7A4BFE2A1FB841EC99BECB`

Apps: [Mudrix](https://github.com/kapsikkum/mudrix), [PhotoScout](https://github.com/kapsikkum/photoscout), [opnscrl](https://github.com/kapsikkum/opnscrl).
Flatpak: Mudrix (`chat.mudrix.desktop`), Conrod (`com.kapsikkum.Conrod`) and Charlotte (`org.charlotte.Charlotte`). All follow their latest release; `flatpak update` picks it up.
Installed Flatpaks update with `flatpak update`.

## How it works

`apps.json` lists the apps and the release assets to use. `.github/workflows/update.yml` runs
`scripts/build.mjs`, which downloads each app's latest APK, writes the F-Droid metadata and builds the SideStore
source (IPAs are linked from the GitHub release, not copied). `fdroid update` then signs the F-Droid index, and
the result is deployed to Pages. It runs every 6 hours, on `repository_dispatch` of type `app-release`, and by hand.

`scripts/flatpak.mjs` does the Linux side: it downloads each app's Flatpak bundle, imports it into one OSTree repo,
signs the commits and the summary with the Flatpak key, and writes the `.flatpakrepo` and one `.flatpakref` per app.
An app without a Flatpak bundle in its release is skipped, so Android and iOS releases keep publishing.

SideStore's "What's new" for a version is that release's notes, cleaned up by `scripts/notes.mjs`. The mobile
releases have no notes of their own, so `"notes"` in `apps.json` names the repo (the web client) whose release of the
same version is used instead.

## Adding an app

Add an entry to `apps.json` (`repo`, the release tag or `latest-stable`, the APK and IPA asset names, the Android
package and iOS bundle id). Asset names may contain `{version}` for releases that put the version in the file name. Only the latest release of each app is kept in the F-Droid repo.

A Linux app also gets a `linux.flatpak` block:

```json
"linux": {
  "flatpak": {
    "id": "com.kapsikkum.Conrod",
    "asset": "Conrod-{version}-x86_64.flatpak",
    "branch": "stable"
  }
}
```

`id` is the Flatpak app id, `asset` the bundle in the release (`{version}` is the tag without its leading `v`, as
for the APK and IPA names), and `branch` defaults to `stable`. Apps without the block are skipped by the Flatpak
build. The release must carry a bundle made with `flatpak build-bundle`.

## Notes

- The F-Droid repo key is the `FDROID_KEYSTORE_BASE64` / `FDROID_KEYSTORE_PASSWORD` secrets. Keep a backup of the
  keystore: if it changes, everyone has to remove and re-add the repo.
- The Flatpak repo is signed with the key whose public half is `flatpak/signing-key.b64`; the private key is the
  `FLATPAK_GPG_PRIVATE_KEY` secret (base64 of the armored key, no passphrase). If that key changes, everyone has to
  remove and re-add the remote, so back it up too.
- F-Droid only installs updates signed by the same key as the installed app, so each app's APK has to be signed
  with a stable key in its own release workflow.
- IPAs are unsigned; SideStore signs them on the device.
