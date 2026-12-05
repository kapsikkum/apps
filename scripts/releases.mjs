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
