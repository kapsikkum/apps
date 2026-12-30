// Release lookup shared by build.mjs and flatpak.mjs. Needs the `gh` CLI (GH_TOKEN).
import { execFileSync } from 'node:child_process';

export const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 1 << 26 });

export const FIELDS = 'tagName,publishedAt,assets,body';

// "latest-stable" is the newest non-pre-release; anything else names a release tag.
export const pickRelease = (app) =>
  JSON.parse(
    app.release === 'latest-stable'
      ? gh('release', 'view', '-R', app.repo, '--json', FIELDS)
      : gh('release', 'view', app.release, '-R', app.repo, '--json', FIELDS)
  );

// The newest stable release that carries an asset, for a release whose iPhone build is still on its way.
export function pickStableWithAsset(app, assetForTag) {
  const listed = JSON.parse(
    gh('release', 'list', '-R', app.repo, '--exclude-drafts', '--exclude-pre-releases', '--json', 'tagName', '-L', '10')
  );
  for (const { tagName } of listed) {
    const rel = JSON.parse(gh('release', 'view', tagName, '-R', app.repo, '--json', FIELDS));
    if (rel.assets.some((a) => a.name === assetForTag(tagName))) return rel;
  }
  return null;
}

// A versioned next prerelease only: vX.Y.Z-next.N. The rolling "next" tag (and
// any other pre-release) is deliberately not matched here.
export const NEXT_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)-next\.(\d+)$/;
export const NEXT_VERSION_RE = /^\d+\.\d+\.\d+-next\.\d+$/;
export const isNextTag = (tag) => NEXT_TAG_RE.test(tag ?? '');
export const isNextVersion = (version) => NEXT_VERSION_RE.test(version ?? '');

const nextParts = (value) => {
  const hit = NEXT_TAG_RE.exec(value ?? '') ?? /^(\d+)\.(\d+)\.(\d+)-next\.(\d+)$/.exec(value ?? '');
  return hit ? hit.slice(1).map(Number) : null;
};

// Compares next versions numerically by X.Y.Z, then by N
// (so 26.12.10-next.2 sorts after 26.12.9-next.99, and -next.10 after -next.2).
export const compareNextVersions = (a, b) => {
  const pa = nextParts(a);
  const pb = nextParts(b);
  if (pa && pb) {
    for (let i = 0; i < pa.length; i += 1) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return 0;
  }
  return String(a).localeCompare(String(b), 'en', { numeric: true });
};

// The latest published (non-draft) versioned vX.Y.Z-next.N pre-release that
// carries the expected bundle asset. `assetForTag(tagName)` returns the asset
// name for a tag; candidates without that asset are passed over. Returns null
// when there is no such release yet. A failure to list releases throws, so the
// caller can log it like "no release yet" instead of failing the stable build.
export function pickNextRelease(app, assetForTag) {
  const listed = JSON.parse(
    gh('release', 'list', '-R', app.repo, '--exclude-drafts', '--json', 'tagName,isDraft,isPrerelease,publishedAt', '-L', '100')
  );
  const candidates = listed
    .filter((rel) => !rel.isDraft && rel.isPrerelease && rel.publishedAt && isNextTag(rel.tagName))
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || compareNextVersions(b.tagName, a.tagName));
  for (const candidate of candidates) {
    const rel = JSON.parse(gh('release', 'view', candidate.tagName, '-R', app.repo, '--json', `${FIELDS},isDraft,isPrerelease`));
    if (rel.isDraft || !rel.isPrerelease || !rel.publishedAt || !isNextTag(rel.tagName)) continue;
    if (assetForTag && !rel.assets?.some((a) => a.name === assetForTag(rel.tagName))) continue;
    return rel;
  }
  return null;
}
