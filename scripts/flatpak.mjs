// Builds one Flatpak repository from the Flatpak bundle in each app's latest GitHub release:
//   flatpak/repo/                   the signed OSTree repo Flatpak clients pull from
//   flatpak/kapsikkum-apps.flatpakrepo, flatpak/<app-id>.flatpakref
//   site/flatpak/                   the same files, ready for Pages
// Mudrix additionally opts in to a signed `next` branch (see the `next` block in apps.json): the latest
// published vX.Y.Z-next.N pre-release bundle is published as //next alongside the default //stable, never
// instead of it. Legacy next bundles are internally //stable and future ones are natively //next; both are
// imported only into a throwaway repo, validated there, and re-committed to //next with
// `flatpak build-commit-from`. Stable bundles carrying an unexpected next ref are rejected.
// Needs `gh` (GH_TOKEN), `flatpak`, `ostree` and `gpg`, and runs from the repository root.
// Signing: FLATPAK_GPG_HOME is the GNUPGHOME holding the private key, FLATPAK_GPG_KEY_ID its key id.
// Tests: FLATPAK_TEST_BUNDLE_DIR reads bundles from a local directory instead of `gh release download`,
// and FLATPAK_APPS_JSON points at another apps.json (so a test app never has to join the real list).
// In a flat test directory, stable bundles have a plain (non-next) version in their file name and next
// bundles carry a -next.N version; alternatively bundles may sit in <branch>/ subdirectories
// (stable/, next/) of the test directory, inside which placement decides the branch.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { compareNextVersions, gh, isNextVersion, pickNextRelease, pickRelease } from './releases.mjs';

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

// The published stable branch (the bundle's own branch for stable releases),
// and the opt-in next branch when an app configures one (Mudrix only, in apps.json).
const stableBranchOf = (app) => app.linux.flatpak.branch ?? 'stable';
const nextBranchOf = (app) => {
  const next = app.linux.flatpak.next;
  if (!next) return undefined;
  return typeof next === 'string' ? next : next.branch;
};
for (const app of apps) {
  const nextBranch = nextBranchOf(app);
  if (nextBranch === undefined) continue;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(nextBranch)) {
    throw new Error(`${app.name}: invalid Flatpak next branch "${nextBranch}" in ${cfgPath}`);
  }
  if (nextBranch === stableBranchOf(app)) {
    throw new Error(`${app.name}: Flatpak next branch "${nextBranch}" must differ from the stable branch, or next would overwrite stable`);
  }
}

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
// Stable and next are kept apart there: in a flat directory a stable bundle's version must not be a
// -next.N version and a next bundle's version must be one; a <branch>/ subdirectory, when it holds a
// matching bundle, decides by placement instead (stable/ still refuses -next.N file names).
function newestLocalBundle(app, kind) {
  const asset = app.linux.flatpak.asset;
  const branch = kind === 'next' ? nextBranchOf(app) : stableBranchOf(app);
  const matches = (dir, accept) => {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return undefined;
    const names = readdirSync(dir).filter((name) => statSync(join(dir, name)).isFile());
    if (!asset.includes('{version}')) {
      return names.includes(asset) && accept(undefined) ? { dir, name: asset } : undefined;
    }
    const [before, after] = asset.split('{version}');
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${escape(before)}(.+)${escape(after)}$`);
    const versions = names
      .map((name) => ({ name, version: re.exec(name)?.[1] }))
      .filter((v) => v.version !== undefined && accept(v.version))
      .sort((a, b) => (isNextVersion(a.version) || isNextVersion(b.version)
        ? compareNextVersions(a.version, b.version)
        : a.version.localeCompare(b.version, 'en', { numeric: true })));
    const newest = versions.at(-1);
    return newest ? { dir, name: newest.name } : undefined;
  };
  const acceptFlat = kind === 'next'
    ? (version) => version !== undefined && isNextVersion(version)
    : (version) => !isNextVersion(version);
  const subdir = branch ? join(testDir, branch) : undefined;
  const placed = subdir ? matches(subdir, kind === 'next' ? () => true : acceptFlat) : undefined;
  if (placed) return placed;
  // A fixed file name cannot tell stable from next in a flat directory; only a <branch>/ dir can.
  if (!asset.includes('{version}') && kind === 'next') return undefined;
  return matches(testDir, acceptFlat);
}

function downloadBundle(app, rel, asset, dir) {
  mkdirSync(dir, { recursive: true });
  if (publicRepo(app)) {
    execFileSync('curl', ['-fL', '--retry', '3', '-o', join(dir, asset),
      `https://github.com/${app.repo}/releases/download/${rel.tagName}/${asset}`], { stdio: 'inherit' });
  } else {
    gh('release', 'download', rel.tagName, '-R', app.repo, '-p', asset, '-D', dir, '--clobber');
  }
}

function fetch() {
  rmSync(BUNDLES, { recursive: true, force: true });
  const failed = [];
  for (const app of apps) {
    const stableBranch = stableBranchOf(app);
    const dir = join(BUNDLES, app.linux.flatpak.id, stableBranch);
    try {
      if (testDir) {
        const found = newestLocalBundle(app, 'stable');
        if (!found) {
          console.log(`${app.name}: no Flatpak bundle in ${testDir}, skipped`);
        } else {
          mkdirSync(dir, { recursive: true });
          cpSync(join(found.dir, found.name), join(dir, found.name));
          console.log(`${app.name}: ${found.name}`);
        }
      } else {
        const rel = (() => {
          try {
            return publicRepo(app) ? publicRelease(app) : pickRelease(app);
          } catch {
            console.log(`${app.name}: no release yet, skipped`);
            return null;
          }
        })();
        if (rel) {
          const asset = assetName(app, rel.tagName.replace(/^v/, ''));
          // A release without a bundle is normal: the app has not shipped Flatpak yet.
          if (!rel.assets.some((a) => a.name === asset)) {
            console.log(`${app.name}: ${rel.tagName} has no ${asset}, skipped`);
          } else {
            downloadBundle(app, rel, asset, dir);
            console.log(`${app.name}: ${asset}`);
          }
        }
      }
    } catch (err) {
      console.error(`${app.name}: download failed: ${String(err.stderr ?? err.message).trim()}`);
      failed.push(app.name);
    }

    const nextBranch = nextBranchOf(app);
    if (!nextBranch) continue;
    const nextDir = join(BUNDLES, app.linux.flatpak.id, nextBranch);
    try {
      if (testDir) {
        const found = newestLocalBundle(app, 'next');
        if (!found) {
          console.log(`${app.name}: no next Flatpak bundle in ${testDir}, skipped`);
        } else {
          mkdirSync(nextDir, { recursive: true });
          cpSync(join(found.dir, found.name), join(nextDir, found.name));
          console.log(`${app.name}: next ${found.name}`);
        }
      } else {
        let rel;
        try {
          rel = pickNextRelease(app, (tag) => assetName(app, tag.replace(/^v/, '')));
        } catch {
          console.log(`${app.name}: no next release yet, skipped`);
        }
        if (rel) {
          const asset = assetName(app, rel.tagName.replace(/^v/, ''));
          downloadBundle(app, rel, asset, nextDir);
          console.log(`${app.name}: next ${asset} (${rel.tagName})`);
        } else if (rel === null) {
          console.log(`${app.name}: no versioned next pre-release with a Flatpak bundle yet, skipped`);
        }
      }
    } catch (err) {
      console.error(`${app.name}: next download failed: ${String(err.stderr ?? err.message).trim()}`);
      failed.push(`${app.name} (next)`);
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

function initRepo(repo) {
  if (!existsSync(join(repo, 'objects'))) run('ostree', ['init', '--repo', repo, '--mode', 'archive']);
}

function ostreeRefs(repo) {
  return run('ostree', ['refs', '--repo', repo]).split('\n').map((s) => s.trim()).filter(Boolean);
}

// The bundle's own app ref must be exactly app/<id>/<arch>/<branch> for one of the allowed branches.
// Anything else — another app, a runtime, several app refs, or an unexpected branch — is rejected here,
// in the throwaway repo, before the bundle can touch the published repo.
function validateBundleRefs(tmpRepo, app, allowedBranches) {
  const { id } = app.linux.flatpak;
  const stableBranch = stableBranchOf(app);
  const nextBranch = nextBranchOf(app);
  const refs = ostreeRefs(tmpRepo);
  const appRefs = refs.filter((r) => r.startsWith(`app/${id}/`));
  const unexpected = refs.filter((r) =>
    (r.startsWith('app/') && !r.startsWith(`app/${id}/`)) ||
    r.startsWith('runtime/') ||
    (r.startsWith('appstream/') && !r.startsWith(`appstream/${id}/`)));
  if (unexpected.length) {
    throw new Error(`${app.name}: bundle contains unexpected ref(s) ${unexpected.join(', ')}, expected only app/${id}/<arch>/<branch>`);
  }
  if (appRefs.length !== 1) {
    throw new Error(`${app.name}: expected exactly one app/${id}/<arch>/<branch> ref in bundle, got ${appRefs.length ? appRefs.join(', ') : 'none'}`);
  }
  const [kind, refId, arch, branch] = appRefs[0].split('/');
  if (kind !== 'app' || refId !== id || !/^[A-Za-z0-9_.-]+$/.test(arch ?? '') || !branch) {
    throw new Error(`${app.name}: bundle has unexpected ref ${appRefs[0]}`);
  }
  if (!allowedBranches.includes(branch)) {
    if (branch === 'next' || branch === nextBranch) {
      throw new Error(`${app.name}: unexpected next ref ${appRefs[0]} in a stable bundle (expected app/${id}/${arch}/${stableBranch}); next bundles belong in the next download`);
    }
    throw new Error(`${app.name}: bundle has unexpected ref ${appRefs[0]} (expected branch ${allowedBranches.join(' or ')})`);
  }
  for (const ref of refs.filter((r) => r.startsWith(`appstream/${id}/`))) {
    const streamBranch = ref.split('/')[3];
    if (!allowedBranches.includes(streamBranch)) {
      throw new Error(`${app.name}: unexpected ref ${ref} in bundle (expected branch ${allowedBranches.join(' or ')})`);
    }
  }
  return { srcRef: appRefs[0], arch, branch };
}

// Import the bundle into a throwaway repo, validate its refs there, then run fn(tmpRepo, info).
// The throwaway repo is deleted afterwards, so a bad or mis-branched bundle never reaches REPO.
function withValidatedBundle(app, bundle, allowedBranches, fn) {
  const tmp = mkdtempSync(join(tmpdir(), 'flatpak-bundle-'));
  try {
    const tmpRepo = join(tmp, 'repo');
    run('ostree', ['init', '--repo', tmpRepo, '--mode', 'archive']);
    try {
      // Importing is also the bundle check: anything that is not a Flatpak bundle fails here.
      run('flatpak', ['build-import-bundle', tmpRepo, bundle]);
    } catch (err) {
      const detail = String(err.stderr ?? err.message).trim();
      throw new Error(`${app.name}: ${basename(bundle)} is not a usable Flatpak bundle:\n${detail}`);
    }
    const info = validateBundleRefs(tmpRepo, app, allowedBranches);
    return fn(tmpRepo, info);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// The source commit's own timestamp, parsed from `ostree show`'s Date line
// ("Date:  2026-12-05 12:34:56 +0000") and returned in the ISO 8601 form
// `flatpak build-commit-from --timestamp` documents. Returns null when it cannot
// be read; build-commit-from then falls back to the source timestamp itself,
// which is the same value.
function sourceTimestamp(tmpRepo, srcRef) {
  let shown;
  try {
    shown = run('ostree', ['show', '--repo', tmpRepo, srcRef]);
  } catch {
    return null;
  }
  const m = shown.match(/^Date:\s+(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) \+0000/m);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]} +0000`;
}

function bundleFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith('.flatpak'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((n) => join(dir, n));
}

function importBundles() {
  const work = [];
  for (const app of apps) {
    const id = app.linux.flatpak.id;
    const stable = bundleFiles(join(BUNDLES, id, stableBranchOf(app)));
    const nextBranch = nextBranchOf(app);
    const next = nextBranch ? bundleFiles(join(BUNDLES, id, nextBranch)) : [];
    if (stable.length || next.length) work.push({ app, stable, next, nextBranch });
  }
  if (!work.length) return 0;
  initRepo(REPO);
  let total = 0;
  for (const { app, stable, next, nextBranch } of work) {
    const { id } = app.linux.flatpak;
    const stableBranch = stableBranchOf(app);
    let imported = 0;
    for (const bundle of stable) {
      // A stable bundle is validated in isolation first, so one carrying an
      // unexpected next ref is rejected instead of landing on //next (or
      // overwriting //stable with a next build) in the published repo.
      withValidatedBundle(app, bundle, [stableBranch], () => {});
      try {
        run('flatpak', ['build-import-bundle', ...signingArgs(), REPO, bundle]);
      } catch (err) {
        const detail = String(err.stderr ?? err.message).trim();
        throw new Error(`${app.name}: ${basename(bundle)} is not a usable Flatpak bundle, or the signing key failed:\n${detail}`);
      }
      imported += 1;
    }
    if (imported) console.log(`${app.name}: imported ${imported} bundle(s)`);
    total += imported;

    for (const bundle of next) {
      const dstBranch = nextBranch;
      // Both bundle shapes are accepted here and neither is imported directly:
      // legacy next bundles are internally //stable, future ones natively //next.
      // Either way the validated source ref is re-committed, signed, to //next
      // in the published repo — the isolated import means a next bundle can
      // never overwrite //stable there. Without --force, build-commit-from
      // reports "no change" when the tree is already published, so re-running
      // every 6 hours does not mint a new commit for the same bundle.
      withValidatedBundle(app, bundle, [...new Set([stableBranch, dstBranch])], (tmpRepo, info) => {
        const dstRef = `app/${id}/${info.arch}/${dstBranch}`;
        const timestamp = sourceTimestamp(tmpRepo, info.srcRef);
        const args = [
          'build-commit-from',
          ...signingArgs(),
          `--src-repo=${tmpRepo}`,
          `--src-ref=${info.srcRef}`,
          ...(timestamp ? [`--timestamp=${timestamp}`] : []),
          REPO,
          dstRef,
        ];
        let out;
        try {
          out = run('flatpak', args);
        } catch (err) {
          const detail = String(err.stderr ?? err.message).trim();
          throw new Error(`${app.name}: next ${basename(bundle)} could not be published as ${dstRef} from ${info.srcRef}, or the signing key failed:\n${detail}`);
        }
        if (/no change/.test(out)) {
          console.log(`${app.name}: next ${basename(bundle)} unchanged (${dstRef}, no new commit)`);
        } else {
          console.log(`${app.name}: next ${basename(bundle)}: ${info.srcRef} -> ${dstRef}${timestamp ? ` (source timestamp ${timestamp})` : ''}`);
        }
      });
      total += 1;
    }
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

const refFileName = (app, branch) => {
  const { id } = app.linux.flatpak;
  return branch === stableBranchOf(app) ? `${id}.flatpakref` : `${id}-${branch}.flatpakref`;
};

function repoFiles() {
  const gpgKey = readFileSync('flatpak/signing-key.b64', 'utf8').replace(/\s+/g, '');
  if (!gpgKey) throw new Error('flatpak/signing-key.b64 is empty; it holds the base64 public signing key');
  const refs = existsSync(REPO) ? ostreeRefs(REPO) : [];
  // One entry per published app/branch: an app's stable branch, plus its next
  // branch when configured and present in the repo. DefaultBranch stays stable.
  const entries = [];
  for (const app of apps) {
    const { id } = app.linux.flatpak;
    // Drop ref files from earlier runs first, so a branch that is no longer
    // published cannot linger in flatpak/ (and be copied into the site).
    rmSync(`flatpak/${refFileName(app, stableBranchOf(app))}`, { force: true });
    const nextBranch = nextBranchOf(app);
    if (nextBranch) rmSync(`flatpak/${refFileName(app, nextBranch)}`, { force: true });
    const branches = [stableBranchOf(app), ...(nextBranch && nextBranch !== stableBranchOf(app) ? [nextBranch] : [])];
    for (const branch of branches) {
      const present = refs.some((ref) => {
        const parts = ref.split('/');
        return parts.length === 4 && parts[0] === 'app' && parts[1] === id && parts[3] === branch;
      });
      if (present) entries.push({ app, branch });
    }
  }
  if (!entries.length) {
    rmSync('flatpak/kapsikkum-apps.flatpakrepo', { force: true });
    return null;
  }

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

  for (const { app, branch } of entries) {
    const { id } = app.linux.flatpak;
    writeFileSync(
      `flatpak/${refFileName(app, branch)}`,
      [
        '[Flatpak Ref]',
        `Title=${branch === stableBranchOf(app) ? app.name : `${app.name} (${branch})`}`,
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
  return entries;
}

function publish(entries) {
  rmSync(SITE, { recursive: true, force: true });
  if (!entries) return;
  mkdirSync(SITE, { recursive: true });
  cpSync(REPO, join(SITE, 'repo'), { recursive: true });
  cpSync('flatpak/kapsikkum-apps.flatpakrepo', join(SITE, 'kapsikkum-apps.flatpakrepo'));
  for (const { app, branch } of entries) {
    const name = refFileName(app, branch);
    cpSync(`flatpak/${name}`, join(SITE, name));
  }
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
      console.log(`Flatpak repo: ${published.map((e) => `${e.app.linux.flatpak.id}//${e.branch}`).join(', ')} (${(bytes / 1e6).toFixed(1)} MB)`);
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
