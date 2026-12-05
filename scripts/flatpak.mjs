// Builds one Flatpak repository from the Flatpak bundle in each app's latest GitHub release:
//   flatpak/repo/                   the signed OSTree repo Flatpak clients pull from
//   flatpak/kapsikkum-apps.flatpakrepo, flatpak/<app-id>.flatpakref
//   site/flatpak/                   the same files, ready for Pages
// Needs `gh` (GH_TOKEN), `flatpak`, `ostree` and `gpg`, and runs from the repository root.
// Signing: FLATPAK_GPG_HOME is the GNUPGHOME holding the private key, FLATPAK_GPG_KEY_ID its key id.
// Tests: FLATPAK_TEST_BUNDLE_DIR reads bundles from a local directory instead of `gh release download`,
// and FLATPAK_APPS_JSON points at another apps.json (so a test app never has to join the real list).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gh, pickRelease } from './releases.mjs';

const REPO = 'flatpak/repo';
const BUNDLES = 'flatpak/bundles';
const SITE = 'site/flatpak';
const REMOTE_NAME = 'kapsikkum-apps';
const BASE_URL = 'https://kapsikkum.github.io/apps/';
const REPO_URL = `${BASE_URL}flatpak/repo/`;
const ICON_URL = `${BASE_URL}flatpak/kapsikkum-apps.png`;

const cfgPath = process.env.FLATPAK_APPS_JSON ?? 'apps.json';
const testDir = process.env.FLATPAK_TEST_BUNDLE_DIR;
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
const apps = cfg.apps.filter((app) => app.linux?.flatpak);
const mode = process.argv.includes('--fetch') ? 'fetch' : process.argv.includes('--build') ? 'build' : 'all';

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28 });

// The release asset name, with {version} standing for the tag without its leading v.
const assetName = (app, tag) => app.linux.flatpak.asset.replaceAll('{version}', tag);

// The workflow token belongs to kapsikkum/apps, so it cannot read a release in
// another owner's repository. Public repositories can still be read without it.
const publicRepo = (app) => !app.repo.startsWith('kapsikkum/');

function publicRelease(app) {
  // The unauthenticated API is rate-limited on shared runners, so read the
  // latest tag from the public release page's redirect instead.
  let tag = app.release;
  if (tag === 'latest' || tag === 'latest-stable') {
    const final = run('curl', ['-fsSL', '-o', '/dev/null', '-w', '%{url_effective}', `https://github.com/${app.repo}/releases/latest`]).trim();
    const at = final.lastIndexOf('/tag/');
    if (at < 0) throw new Error(`no release for ${app.repo}`);
    tag = final.slice(at + 5);
  }
  return { tagName: tag, assets: [{ name: assetName(app, tag.replace(/^v/, '')) }] };
}

// The test directory holds every bundle ever built, so take the highest version that matches the pattern.
function newestLocalBundle(app) {
  const asset = app.linux.flatpak.asset;
  if (!asset.includes('{version}')) return readdirSync(testDir).includes(asset) ? asset : undefined;
  const [before, after] = asset.split('{version}');
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escape(before)}(.+)${escape(after)}$`);
  const versions = readdirSync(testDir)
    .map((name) => ({ name, version: re.exec(name)?.[1] }))
    .filter((v) => v.version !== undefined)
    .sort((a, b) => a.version.localeCompare(b.version, 'en', { numeric: true }));
  return versions.at(-1)?.name;
}

function fetch() {
  rmSync(BUNDLES, { recursive: true, force: true });
  const failed = [];
  for (const app of apps) {
    const dir = join(BUNDLES, app.linux.flatpak.id);
    try {
      if (testDir) {
        const name = newestLocalBundle(app);
        if (!name) {
          console.log(`${app.name}: no Flatpak bundle in ${testDir}, skipped`);
          continue;
        }
        mkdirSync(dir, { recursive: true });
        cpSync(join(testDir, name), join(dir, name));
        console.log(`${app.name}: ${name}`);
        continue;
      }
      const rel = (() => {
        try {
          return publicRepo(app) ? publicRelease(app) : pickRelease(app);
        } catch {
          console.log(`${app.name}: no release yet, skipped`);
          return null;
        }
      })();
      if (!rel) continue;
      const asset = assetName(app, rel.tagName.replace(/^v/, ''));
      // A release without a bundle is normal: the app has not shipped Flatpak yet.
      if (!rel.assets.some((a) => a.name === asset)) {
        console.log(`${app.name}: ${rel.tagName} has no ${asset}, skipped`);
        continue;
      }
      mkdirSync(dir, { recursive: true });
      if (publicRepo(app)) {
        execFileSync('curl', ['-fL', '--retry', '3', '-o', join(dir, asset),
          `https://github.com/${app.repo}/releases/download/${rel.tagName}/${asset}`], { stdio: 'inherit' });
      } else {
        gh('release', 'download', rel.tagName, '-R', app.repo, '-p', asset, '-D', dir, '--clobber');
      }
      console.log(`${app.name}: ${asset}`);
    } catch (err) {
      console.error(`${app.name}: download failed: ${String(err.stderr ?? err.message).trim()}`);
      failed.push(app.name);
    }
  }
  // Let the workflow's flatpak fetch step go red, but never stop the other steps from publishing.
  if (failed.length) throw new Error(`could not download the Flatpak bundle for ${failed.join(', ')}`);
}

// The signature proves the repo came from us: `flatpak` fails an install whose commit or summary does not verify
// against this key.
function signingArgs() {
  const id = process.env.FLATPAK_GPG_KEY_ID;
  const home = process.env.FLATPAK_GPG_HOME;
  if (!id || !home) throw new Error('FLATPAK_GPG_KEY_ID and FLATPAK_GPG_HOME must be set to sign the repo');
  return [`--gpg-sign=${id}`, `--gpg-homedir=${home}`];
}

function importBundles() {
  const dirs = apps.map((app) => [app, join(BUNDLES, app.linux.flatpak.id)]).filter(([, dir]) => existsSync(dir));
  if (!dirs.length) return 0;
  if (!existsSync(join(REPO, 'objects'))) run('ostree', ['init', '--repo', REPO, '--mode', 'archive']);
  let total = 0;
  for (const [app, dir] of dirs) {
    let imported = 0;
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.flatpak'))) {
      const bundle = join(dir, name);
      try {
        // Importing is also the bundle check: anything that is not a Flatpak bundle fails here.
        run('flatpak', ['build-import-bundle', ...signingArgs(), REPO, bundle]);
      } catch (err) {
        const detail = String(err.stderr ?? err.message).trim();
        throw new Error(`${app.name}: ${name} is not a usable Flatpak bundle, or the signing key failed:\n${detail}`);
      }
      imported += 1;
    }
    if (imported) console.log(`${app.name}: imported ${imported} bundle(s)`);
    total += imported;
  }
  return total;
}

function updateRepo() {
  // --prune keeps only the newest commit per app/branch plus one previous one; older uploads are dropped so the
  // published repo stays small.
  run('flatpak', [
    'build-update-repo',
    ...signingArgs(),
    '--generate-static-deltas',
    '--prune',
    '--prune-depth=2',
    REPO,
  ]);
}

function repoFiles() {
  const gpgKey = readFileSync('flatpak/signing-key.b64', 'utf8').replace(/\s+/g, '');
  if (!gpgKey) throw new Error('flatpak/signing-key.b64 is empty; it holds the base64 public signing key');
  const refs = existsSync(REPO)
    ? run('ostree', ['refs', '--repo', REPO]).split('\n').filter(Boolean)
    : [];
  const published = apps.filter((app) => {
    const { id, branch = 'stable' } = app.linux.flatpak;
    return refs.some((ref) => ref.startsWith(`app/${id}/`) && ref.endsWith(`/${branch}`));
  });
  if (!published.length) return null;

  const repoFile = [
    '[Flatpak Repo]',
    'Title=kapsikkum apps',
    `Url=${REPO_URL}`,
    `Homepage=${BASE_URL}`,
    'Comment=Linux builds of kapsikkum apps.',
    'Description=Flatpak builds of kapsikkum apps, served from GitHub Pages. Add this remote once, then install any app with flatpak install kapsikkum-apps <app id>.',
    `Icon=${ICON_URL}`,
    `GPGKey=${gpgKey}`,
    'DefaultBranch=stable',
    '',
  ].join('\n');
  writeFileSync('flatpak/kapsikkum-apps.flatpakrepo', repoFile);

  for (const app of published) {
    const { id, branch = 'stable' } = app.linux.flatpak;
    writeFileSync(
      `flatpak/${id}.flatpakref`,
      [
        '[Flatpak Ref]',
        `Title=${app.name}`,
        `Name=${id}`,
        `Branch=${branch}`,
        `Url=${REPO_URL}`,
        'IsRuntime=false',
        `SuggestRemoteName=${REMOTE_NAME}`,
        'RuntimeRepo=https://dl.flathub.org/repo/flathub.flatpakrepo',
        `GPGKey=${gpgKey}`,
        '',
      ].join('\n')
    );
  }
  return published;
}

function publish(published) {
  rmSync(SITE, { recursive: true, force: true });
  if (!published) return;
  mkdirSync(SITE, { recursive: true });
  cpSync(REPO, join(SITE, 'repo'), { recursive: true });
  cpSync('flatpak/kapsikkum-apps.flatpakrepo', join(SITE, 'kapsikkum-apps.flatpakrepo'));
  for (const app of published) cpSync(`flatpak/${app.linux.flatpak.id}.flatpakref`, join(SITE, `${app.linux.flatpak.id}.flatpakref`));
  cpSync('flatpak/kapsikkum-apps.png', join(SITE, 'kapsikkum-apps.png'));
}

function main() {
  if (mode === 'all' || mode === 'fetch') fetch();
  if (mode === 'all' || mode === 'build') {
    const imported = importBundles();
    if (imported) updateRepo();
    const published = repoFiles();
    publish(published);
    if (published) {
      const bytes = execFileSync('du', ['-sb', REPO], { encoding: 'utf8' }).split('\t')[0];
      console.log(`Flatpak repo: ${published.map((a) => a.linux.flatpak.id).join(', ')} (${(bytes / 1e6).toFixed(1)} MB)`);
    } else {
      console.log('No Flatpak bundles published yet, the Flatpak part of the site is empty');
    }
  }
}

try {
  main();
} catch (err) {
  // One clear line: the workflow log stays readable, and the step still fails.
  console.error(`flatpak: ${err.message}`);
  process.exit(1);
}
