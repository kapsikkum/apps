// Pulls each app's latest release from GitHub and produces what the two repos need:
//   fdroid/repo/<apk>        the APKs `fdroid update` indexes
//   fdroid/metadata/<id>.yml F-Droid metadata
//   site/sidestore.json      the AltStore/SideStore source (IPAs stay on the GitHub release)
// Needs the `gh` CLI (GH_TOKEN) and runs from the repository root.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanNotes } from './notes.mjs';
import { gh, pickRelease, pickStableWithAsset } from './releases.mjs';

const cfg = JSON.parse(readFileSync('apps.json', 'utf8'));

// SideStore refuses an IPA whose own version differs from the one the source lists, so a rolling release
// (no version in its tag) is versioned by what the IPA says about itself.
function ipaVersion(app, rel) {
  const dir = mkdtempSync(join(tmpdir(), 'ipa-'));
  try {
    gh('release', 'download', rel.tagName, '-R', app.repo, '-p', app.ios.asset, '-D', dir, '--clobber');
    const py =
      'import plistlib,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); ' +
      'n=[n for n in z.namelist() if n.count("/")==2 and n.endswith(".app/Info.plist")][0]; ' +
      'print(plistlib.loads(z.read(n))["CFBundleShortVersionString"])';
    return execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', py, join(dir, app.ios.asset)], { encoding: 'utf8' }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// What's new for a version: the app's own release notes, or, when it has none (the mobile releases don't), the
// notes of the release of the same version in the repo named by `notes` (the web client the mobile app wraps).
function releaseNotes(app, rel, version) {
  const own = cleanNotes(rel.body);
  if (own || !app.notes) return own;
  try {
    return cleanNotes(JSON.parse(gh('release', 'view', `v${version}`, '-R', app.notes, '--json', 'body')).body);
  } catch {
    return '';
  }
}

rmSync('fdroid/repo', { recursive: true, force: true });
mkdirSync('fdroid/repo', { recursive: true });
mkdirSync('fdroid/metadata', { recursive: true });
mkdirSync('site', { recursive: true });

const source = {
  name: cfg.name,
  identifier: 'io.github.kapsikkum.apps',
  subtitle: cfg.description,
  description: cfg.description,
  website: cfg.url,
  iconURL: cfg.apps[0].icon,
  tintColor: cfg.apps[0].tint,
  apps: [],
  news: [],
};

for (const app of cfg.apps) {
  let rel;
  try {
    rel = pickRelease(app);
  } catch {
    console.log(`${app.name}: no release yet, skipped`);
    continue;
  }
  const tag = rel.tagName.replace(/^v/, '');
  // Asset names may contain "{version}" (the tag without its leading "v"), for releases that put it in the file name.
  const ipaName = app.ios?.asset;
  if (app.ios) app.ios.asset = app.ios.asset.replaceAll('{version}', tag);
  if (app.android) app.android.assets = app.android.assets.map((n) => n.replaceAll('{version}', tag));
  const rolling = !/^\d/.test(tag);
  // A rolling "latest" release is overwritten in place, so its publish date never moves: it is dated by when its
  // assets were last replaced instead, and versioned by the IPA's own version.
  const wanted = [app.ios?.asset, ...(app.android?.assets ?? [])];
  const stamps = rel.assets.filter((a) => wanted.includes(a.name)).map((a) => a.updatedAt);
  const releasedAt = rolling ? stamps.sort().at(-1) ?? rel.publishedAt : rel.publishedAt;
  const hasIpa = app.ios && rel.assets.some((a) => a.name === app.ios.asset);
  const version = !rolling ? tag : hasIpa ? ipaVersion(app, rel) : releasedAt.slice(0, 10).replaceAll('-', '.');
  console.log(`${app.name}: ${rel.tagName} (${version})`);

  if (app.android) {
    // Every listed APK the release has (an older release may still carry the universal one).
    for (const name of app.android.assets) {
      if (rel.assets.some((a) => a.name === name)) {
        gh('release', 'download', rel.tagName, '-R', app.repo, '-p', name, '-D', 'fdroid/repo', '--clobber');
      }
    }
    writeFileSync(
      `fdroid/metadata/${app.android.package}.yml`,
      [
        'Categories:',
        '  - Internet',
        `License: ${app.license}`,
        `SourceCode: https://github.com/${app.repo}`,
        `IssueTracker: https://github.com/${app.repo}/issues`,
        'AuthorName: kapsikkum',
        `Name: ${app.name}`,
        `Summary: ${app.subtitle}`,
        'Description: |-',
        `  ${app.description}`,
        '',
      ].join('\n')
    );
  }

  // The iPhone build can be added to a release later: until then the source keeps the version before it.
  let ipaRel = rel;
  if (app.ios && !hasIpa && app.release === 'latest-stable') {
    ipaRel = pickStableWithAsset(app, (t) => ipaName.replaceAll('{version}', t.replace(/^v/, '')));
    if (ipaRel) app.ios.asset = ipaName.replaceAll('{version}', ipaRel.tagName.replace(/^v/, ''));
    console.log(`${app.name}: no iPhone build yet, ${ipaRel ? `keeping ${ipaRel.tagName}` : 'none listed'}`);
  }
  const ipa = app.ios && ipaRel?.assets.find((a) => a.name === app.ios.asset);
  if (ipa) {
    const ipaVer = ipaRel === rel ? version : ipaRel.tagName.replace(/^v/, '');
    source.apps.push({
      name: app.name,
      bundleIdentifier: app.ios.bundleId,
      developerName: 'kapsikkum',
      subtitle: app.subtitle,
      localizedDescription: app.description,
      iconURL: app.icon,
      tintColor: app.tint,
      screenshotURLs: [],
      versions: [
        {
          version: ipaVer,
          date: ipaRel === rel ? releasedAt : ipaRel.publishedAt,
          size: ipa.size,
          downloadURL: ipa.url,
          localizedDescription: releaseNotes(app, ipaRel, ipaVer),
          minOSVersion: app.ios.minOS ?? '15.0',
        },
      ],
    });
  }
}

writeFileSync('site/sidestore.json', `${JSON.stringify(source, null, 2)}\n`);
