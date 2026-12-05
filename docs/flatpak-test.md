# Flatpak end to end test

Run locally on 2026-12-05, not on the GitHub runner. It builds a throwaway Flatpak app, feeds its bundles to
`scripts/flatpak.mjs`, serves the generated site with `python3 -m http.server`, and installs and updates the app
through Flatpak from that served repo. The real signing key was not used: the test generated its own key
(`57011AD733738E90`) in a throwaway `GNUPGHOME`, and `flatpak/signing-key.b64` in the repository was left untouched.
The client used a local copy of the generated `.flatpakrepo` with `Url=http://localhost:8099/flatpak/repo/` and the
test public key.

Environment: `nix-shell -p flatpak-builder ostree gnupg nodejs_22`, Flatpak 1.18.4, flatpak-builder 1.4.10,
OSTree 2026.2, Node 22.23.3, GnuPG 2.4.9. Isolated installation:
`FLATPAK_USER_DIR=/tmp/opencode/flatpak-e2e/user`. Runtimes came from Flathub:
`flatpak --user install -y flathub org.freedesktop.Platform//24.08 org.freedesktop.Sdk//24.08`.

The test app is `com.kapsikkum.Hello`, a one-file shell script on `org.freedesktop.Platform//24.08`, described by
`/tmp/opencode/flatpak-e2e/test-apps.json` (used through `FLATPAK_APPS_JSON`, so the real `apps.json` never had a
test app). `FLATPAK_TEST_BUNDLE_DIR` replaced `gh release download` with a local directory.

## 1.0.0: bundle and repo

```
$ flatpak-builder --user --force-clean --disable-rofiles-fuse --state-dir=... --repo=... Hello.json
...
Exporting com.kapsikkum.Hello to repo
Commit: 9ed3c98e0b6a53548faf34d00c7957cde04d7878ad48ed1ad572372029a295ea
$ flatpak build-bundle .../hello-repo .../bundles/Hello-1.0.0-x86_64.flatpak com.kapsikkum.Hello stable
$ FLATPAK_TEST_BUNDLE_DIR=.../bundles node scripts/flatpak.mjs
Hello: Hello-1.0.0-x86_64.flatpak
Hello: imported 1 bundle(s)
Flatpak repo: com.kapsikkum.Hello (0.0 MB)
```

The bundle is not signed: `build-import-bundle --gpg-sign` signs the commit when it enters the repo, and
`build-update-repo --gpg-sign` signs the summary. The generated files:

```
site/flatpak/
  com.kapsikkum.Hello.flatpakref
  kapsikkum-apps.flatpakrepo
  kapsikkum-apps.png
  repo/            (config, objects, refs, summary, summary.sig, deltas, ...)
```

## Install and run

```
$ flatpak --user remote-add kapsikkum-test http://localhost:8099/flatpak/kapsikkum-test.flatpakrepo
$ flatpak --user install -y kapsikkum-test com.kapsikkum.Hello
 1.	com.kapsikkum.Hello	stable	i	kapsikkum-test	< 622 bytes
Installing… 100%
Installation complete.
$ flatpak --user run com.kapsikkum.Hello
Hello from com.kapsikkum.Hello 1.0.0
```

The `.flatpakref` was checked the same way: `flatpak install --from` accepted the generated file (with the local
`Url` and test key) and installed `com.kapsikkum.Hello`.

## Update to 1.0.1

The app was rebuilt with a `1.0.1` string in its script and `flatpak build-bundle` produced
`Hello-1.0.1-x86_64.flatpak`. `flatpak.mjs` picked the newest matching bundle, imported it into the same repo, and
republished the site; the client then updated:

```
$ node scripts/flatpak.mjs
Hello: Hello-1.0.1-x86_64.flatpak
Hello: imported 1 bundle(s)
Flatpak repo: com.kapsikkum.Hello (0.0 MB)
$ flatpak --user update -y
Updating… 100%
Updates complete.
$ flatpak --user run com.kapsikkum.Hello
Hello from com.kapsikkum.Hello 1.0.1
```

The repo keeps the newest commit plus the previous one (`--prune --prune-depth=2`):

```
$ ostree log --repo flatpak/repo app/com.kapsikkum.Hello/x86_64/stable | grep ^commit
commit d06a3325b6cb7143b1c1d8f34b1e490b6485ac87de5f378d5522f6ce239d1c5f   (1.0.1)
commit 9ed3c98e0b6a53548faf34d00c7957cde04d7878ad48ed1ad572372029a295ea   (1.0.0)
```

Importing the same bundle again (the two-phase workflow re-runs) is a no-op for the ref.

## The signature is really checked

The summary is signed by the test key. OSTree stores signatures behind an `ostree.gpgsigs` header, so it has to be
unwrapped before `gpg` can read it:

```
$ tail -c +17 flatpak/repo/summary.sig > summary-raw.sig
$ gpg --verify summary-raw.sig flatpak/repo/summary
gpg: Signature made ... using RSA key ...57011AD733738E90
gpg: Good signature from "kapsikkum flatpak test <test@kapsikkum.com>" [ultimate]

$ flatpak --user remote-add kapsikkum-bad .../kapsikkum-bad.flatpakrepo   # same repo, wrong GPGKey
$ flatpak --user install -y kapsikkum-bad com.kapsikkum.Hello
error: Unable to load summary from remote kapsikkum-bad: Signature made ... using RSA key ID 57011AD733738E90
Can't check signature: public key not found
$ echo $?
1
```

The repository is signed, the remote only holds the wrong public key, and Flatpak refuses the install. Nothing was
installed.

## Failure paths

A release without a bundle is skipped quietly, and `--fetch` exits 0:

```
$ FLATPAK_TEST_BUNDLE_DIR=/tmp/opencode/flatpak-e2e/empty node scripts/flatpak.mjs --fetch
Hello: no Flatpak bundle in /tmp/opencode/flatpak-e2e/empty, skipped
$ echo $?
0
```

A corrupt bundle fails the build step with a clear message and exit 1:

```
$ FLATPAK_TEST_BUNDLE_DIR=.../corrupt node scripts/flatpak.mjs
Hello: Hello-1.0.1-x86_64.flatpak
flatpak: Hello: Hello-1.0.1-x86_64.flatpak is not a usable Flatpak bundle, or the signing key failed:
error: Invalid checksum of length 0 expected 32
$ echo $?
1
```

## Not verified here

- The GitHub runner itself: apt packages, Pages upload and deployment.
- `gh release download` against the real releases (no `GH_TOKEN` here), including whether Conrod's release has
  `Conrod-<version>-x86_64.flatpak`.
- The production URLs and the 800 MB site-size guard.
- Opening the `.flatpakrepo` or `.flatpakref` in GNOME Software or Discover (only the CLI paths were tested).
