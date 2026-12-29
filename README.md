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
Installed Flatpaks update with `flatpak update`. Mudrix also has an opt-in `next` branch (see below); `stable` remains the default for every app.

## Mudrix on the Flatpak `next` branch (opt-in)

Mudrix is the only app with a `next` branch. It is built from the latest published `vX.Y.Z-next.N` pre-release
that carries a Flatpak bundle (the rolling `next` release is not used). The branch is signed with the same
Flatpak key as `stable`, and it is published alongside `stable` — it never replaces or overwrites it. The
repository's default branch stays `stable`, so nothing changes unless you ask for `next` explicitly.

Add the remote once, then install either branch under the same app id, `chat.mudrix.desktop`:

```sh
flatpak remote-add --if-not-exists kapsikkum-apps https://kapsikkum.github.io/apps/flatpak/kapsikkum-apps.flatpakrepo

# stable (the default)
flatpak install kapsikkum-apps chat.mudrix.desktop

# next (opt-in pre-releases)
flatpak install kapsikkum-apps chat.mudrix.desktop//next
```

Both branches can be installed side by side. Choose which one your desktop launcher and `flatpak run
chat.mudrix.desktop` start — and which one updates as the current version — with `flatpak make-current`:

```sh
# switch the launcher to next
flatpak make-current chat.mudrix.desktop next

# switch back to stable
flatpak make-current chat.mudrix.desktop stable
```

Switching current does not uninstall the other branch. A direct-install file for next is also published at
`https://kapsikkum.github.io/apps/flatpak/chat.mudrix.desktop-next.flatpakref` (`flatpak install --from <url>`).

Two things to know before opting in:

- **Data is shared.** Both branches are the same app id, so they share one per-user data directory
  (`~/.var/app/chat.mudrix.desktop/` for a `--user` install): sign-ins, settings and cache carry across
  stable and next, in both directions. A next build can migrate or break that shared data, so do not opt in
  if losing it would matter.
- **No host permissions are added.** `next` is the same sandboxed app with the same manifest permissions as
  `stable`; opting in does not grant host filesystem access or any other extra permission.

`next` is for testing pre-releases and can break or change behaviour; use `stable` for everyday use.

## How it works

`apps.json` lists the apps and the release assets to use. `.github/workflows/update.yml` runs
`scripts/build.mjs`, which downloads each app's latest APK, writes the F-Droid metadata and builds the SideStore
source (IPAs are linked from the GitHub release, not copied). `fdroid update` then signs the F-Droid index, and
the result is deployed to Pages. It runs every 6 hours, on `repository_dispatch` of type `app-release`, and by hand.

`scripts/flatpak.mjs` does the Linux side: it downloads each app's Flatpak bundle, imports it into one OSTree repo,
signs the commits and the summary with the Flatpak key, and writes the `.flatpakrepo` and one `.flatpakref` per published app branch.
An app without a Flatpak bundle in its release is skipped, so Android and iOS releases keep publishing.

For Mudrix, the script also fetches the latest published `vX.Y.Z-next.N` pre-release bundle and publishes it as a
signed `//next` branch next to `//stable` (the `.flatpakrepo` keeps `DefaultBranch=stable`). Current next bundles
are internally `//stable`, and future ones will be natively `//next`; either shape is imported only into a
throwaway repo, validated there (app id, architecture and branch), and re-committed to `//next` with
`flatpak build-commit-from` using the source commit's timestamp and without `--force`, so a `next` bundle can
never overwrite `stable` and re-running every 6 hours does not mint a new commit for an unchanged bundle.
Stable bundles are likewise validated in isolation first, and a stable bundle carrying an unexpected `next` ref
is rejected. Other apps and the mobile (Android/iOS) publishing are unaffected.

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

An app may additionally opt in to a pre-release branch with a `next` block (only Mudrix does):

```json
"linux": {
  "flatpak": {
    "id": "chat.mudrix.desktop",
    "asset": "mudrix-{version}.flatpak",
    "branch": "stable",
    "next": { "branch": "next" }
  }
}
```

With `next` configured, the script uses the latest published, non-draft `vX.Y.Z-next.N` pre-release that carries
the bundle (the rolling `next` tag is excluded) and publishes it, signed, as that branch alongside — never on top
of — `stable`. Legacy next bundles (internally `//stable`) and native `//next` bundles are both accepted;
a stable bundle with an unexpected `next` ref is rejected. `next.branch` must differ from `branch`.

For local testing, `FLATPAK_TEST_BUNDLE_DIR` is split by branch: in a flat directory, stable bundles carry a
plain version in their file name and next bundles carry `-next.N` (the newest of each is fetched); or bundles
can be placed in `stable/` and `next/` subdirectories of the test directory.

## Notes

- The F-Droid repo key is the `FDROID_KEYSTORE_BASE64` / `FDROID_KEYSTORE_PASSWORD` secrets. Keep a backup of the
  keystore: if it changes, everyone has to remove and re-add the repo.
- The Flatpak repo is signed with the key whose public half is `flatpak/signing-key.b64`; the private key is the
  `FLATPAK_GPG_PRIVATE_KEY` secret (base64 of the armored key, no passphrase). If that key changes, everyone has to
  remove and re-add the remote, so back it up too.
- F-Droid only installs updates signed by the same key as the installed app, so each app's APK has to be signed
  with a stable key in its own release workflow.
- IPAs are unsigned; SideStore signs them on the device.
