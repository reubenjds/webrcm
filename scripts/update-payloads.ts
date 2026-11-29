#!/usr/bin/env node
/**
 * Payload Update Script
 * Checks GitHub for new releases of Hekate and Atmosphere,
 * downloads new payload files, and updates the manifest.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';

interface PayloadVersion {
  version: string;
  prerelease: boolean;
  file: string;
  date: string;
  url: string;
}

interface PayloadEntry {
  name: string;
  repo: string;
  latest: string;
  versions: PayloadVersion[];
}

interface Manifest {
  hekate: PayloadEntry;
  fusee: PayloadEntry;
  lastUpdated: string;
  maxVersionsToKeep: number;
}

interface GitHubRelease {
  tag_name: string;
  prerelease: boolean;
  published_at: string;
  html_url: string;
  assets: Array<{
    name: string;
    browser_download_url: string;
  }>;
}

const PAYLOADS_DIR = path.join(process.cwd(), 'public', 'payloads');
const MANIFEST_PATH = path.join(PAYLOADS_DIR, 'manifest.json');

async function fetchJSON<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const options = {
      headers: {
        'User-Agent': 'WebRCM-Payload-Updater',
        'Accept': 'application/vnd.github.v3+json',
      },
    };

    https.get(url, options, (res) => {
      // Handle redirects
      if (
        res.statusCode === 301 ||
        res.statusCode === 302 ||
        res.statusCode === 307 ||
        res.statusCode === 308
      ) {
        const location = res.headers.location;

        res.resume();

        if (!location) {
          reject(new Error('GitHub API redirect missing location header'));
          return;
        }

        fetchJSON<T>(new URL(location, url).toString())
          .then(resolve)
          .catch(reject);

        return;
      }

      let data = '';

      res.on('data', (chunk) => (data += chunk));

      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(
            new Error(
              `GitHub API returned HTTP ${res.statusCode}: ${data}`
            )
          );
          return;
        }

        try {
          resolve(JSON.parse(data) as T);
        } catch (e) {
          reject(new Error(`Failed to parse GitHub API JSON: ${e}`));
        }
      });
    }).on('error', reject);
  });
}

async function downloadFile(url: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const downloadUrl = (currentUrl: string) => {
      https.get(currentUrl, (res) => {
        // Handle redirects
        if (
          res.statusCode === 301 ||
          res.statusCode === 302 ||
          res.statusCode === 307 ||
          res.statusCode === 308
        ) {
          const location = res.headers.location;

          res.resume();

          if (!location) {
            reject(new Error('Download redirect missing location header'));
            return;
          }

          downloadUrl(new URL(location, currentUrl).toString());
          return;
        }

        if (res.statusCode !== 200) {
          let errorData = '';

          res.on('data', (chunk) => (errorData += chunk));

          res.on('end', () => {
            reject(
              new Error(
                `Download failed with HTTP ${res.statusCode}: ${errorData}`
              )
            );
          });

          return;
        }

        const file = fs.createWriteStream(destPath);

        file.on('error', (err) => {
          res.destroy();
          fs.unlink(destPath, () => {});
          reject(err);
        });

        res.on('error', (err) => {
          file.destroy();
          fs.unlink(destPath, () => {});
          reject(err);
        });

        file.on('finish', () => {
          file.close((err) => {
            if (err) {
              fs.unlink(destPath, () => {});
              reject(err);
              return;
            }

            resolve();
          });
        });

        res.pipe(file);
      }).on('error', (err) => {
        fs.unlink(destPath, () => {});
        reject(err);
      });
    };

    downloadUrl(url);
  });
}

function loadManifest(): Manifest {
  const data = fs.readFileSync(MANIFEST_PATH, 'utf-8');
  return JSON.parse(data);
}

function saveManifest(manifest: Manifest): void {
  manifest.lastUpdated = new Date().toISOString();
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
}

function parseVersion(tagName: string): string {
  if (typeof tagName !== 'string' || !tagName.trim()) {
    throw new Error(`Invalid release tag_name: ${tagName}`);
  }

  // Remove 'v' prefix if present
  return tagName.replace(/^v/, '');
}

function validateRelease(
  release: GitHubRelease,
  releaseName: string
): void {
  if (!release || typeof release !== 'object') {
    throw new Error(`Invalid ${releaseName} release response`);
  }

  if (typeof release.tag_name !== 'string' || !release.tag_name.trim()) {
    throw new Error(
      `Invalid ${releaseName} release: missing or invalid tag_name. Response: ${JSON.stringify(release)}`
    );
  }

  if (!Array.isArray(release.assets)) {
    throw new Error(
      `Invalid ${releaseName} release: missing or invalid assets array`
    );
  }

  if (!release.published_at || !release.html_url) {
    throw new Error(
      `Invalid ${releaseName} release: missing published_at or html_url`
    );
  }
}

async function checkAndUpdateHekate(manifest: Manifest): Promise<boolean> {
  console.log('Checking Hekate releases...');

  const release = await fetchJSON<GitHubRelease>(
    'https://api.github.com/repos/CTCaer/hekate/releases/latest'
  );

  validateRelease(release, 'Hekate');

  const version = parseVersion(release.tag_name);

  if (manifest.hekate.latest === version) {
    console.log(`Hekate is up to date (v${version})`);
    return false;
  }

  console.log(`New Hekate version found: v${version}`);

  // Find the payload binary
  const payloadAsset = release.assets.find(
    (a) =>
      typeof a.name === 'string' &&
      a.name.match(/^hekate_ctcaer_[\d.]+\.bin$/) &&
      !a.name.includes('ram8GB')
  );

  if (!payloadAsset || !payloadAsset.browser_download_url) {
    console.error('Could not find Hekate payload binary in release assets');
    return false;
  }

  const fileName = `hekate_ctcaer_${version}.bin`;
  const destPath = path.join(PAYLOADS_DIR, 'hekate', fileName);

  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  console.log(`Downloading ${payloadAsset.name}...`);
  await downloadFile(payloadAsset.browser_download_url, destPath);

  // Update manifest
  const newVersion: PayloadVersion = {
    version,
    prerelease: release.prerelease,
    file: fileName,
    date: release.published_at.split('T')[0],
    url: release.html_url,
  };

  manifest.hekate.versions.unshift(newVersion);
  manifest.hekate.latest = version;

  // Trim old versions
  if (manifest.hekate.versions.length > manifest.maxVersionsToKeep) {
    const removed = manifest.hekate.versions.splice(manifest.maxVersionsToKeep);

    for (const old of removed) {
      const oldPath = path.join(PAYLOADS_DIR, 'hekate', old.file);

      if (fs.existsSync(oldPath)) {
        fs.unlinkSync(oldPath);
        console.log(`Removed old version: ${old.file}`);
      }
    }
  }

  console.log(`Hekate updated to v${version}`);
  return true;
}

async function checkAndUpdateFusee(manifest: Manifest): Promise<boolean> {
  console.log('Checking Atmosphere releases...');

  const release = await fetchJSON<GitHubRelease>(
    'https://api.github.com/repos/Atmosphere-NX/Atmosphere/releases/latest'
  );

  validateRelease(release, 'Atmosphere');

  const version = parseVersion(release.tag_name);

  if (manifest.fusee.latest === version) {
    console.log(`Fusee is up to date (v${version})`);
    return false;
  }

  console.log(`New Atmosphere version found: v${version}`);

  // Find fusee.bin
  const payloadAsset = release.assets.find(
    (a) => a.name === 'fusee.bin'
  );

  if (!payloadAsset || !payloadAsset.browser_download_url) {
    console.error('Could not find fusee.bin in release assets');
    return false;
  }

  const fileName = `fusee_${version}.bin`;
  const destPath = path.join(PAYLOADS_DIR, 'fusee', fileName);

  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  console.log('Downloading fusee.bin...');
  await downloadFile(payloadAsset.browser_download_url, destPath);

  // Update manifest
  const newVersion: PayloadVersion = {
    version,
    prerelease: release.prerelease,
    file: fileName,
    date: release.published_at.split('T')[0],
    url: release.html_url,
  };

  manifest.fusee.versions.unshift(newVersion);
  manifest.fusee.latest = version;

  // Trim old versions
  if (manifest.fusee.versions.length > manifest.maxVersionsToKeep) {
    const removed = manifest.fusee.versions.splice(manifest.maxVersionsToKeep);

    for (const old of removed) {
      const oldPath = path.join(PAYLOADS_DIR, 'fusee', old.file);

      if (fs.existsSync(oldPath)) {
        fs.unlinkSync(oldPath);
        console.log(`Removed old version: ${old.file}`);
      }
    }
  }

  console.log(`Fusee updated to v${version}`);
  return true;
}

async function main() {
  console.log('WebRCM Payload Updater\n');

  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error('Manifest not found at:', MANIFEST_PATH);
    process.exit(1);
  }

  const manifest = loadManifest();

  let updated = false;
  const updatedPayloads: string[] = [];

  try {
    const hekateUpdated = await checkAndUpdateHekate(manifest);
    const fuseeUpdated = await checkAndUpdateFusee(manifest);

    if (hekateUpdated) {
      updatedPayloads.push(`Hekate to v${manifest.hekate.latest}`);
    }

    if (fuseeUpdated) {
      updatedPayloads.push(`Fusee to v${manifest.fusee.latest}`);
    }

    updated = hekateUpdated || fuseeUpdated;
  } catch (error) {
    console.error('Error during update:', error);
    process.exit(1);
  }

  if (updated) {
    saveManifest(manifest);

    console.log('\nManifest updated successfully!');

    const commitMessage = `chore(payloads): update ${updatedPayloads.join(' and ')}`;

    console.log(`Commit message: ${commitMessage}`);

    // Set output for GitHub Actions
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(
        process.env.GITHUB_OUTPUT,
        `updated=true\ncommit_message=${commitMessage}\n`
      );
    }
  } else {
    console.log('\nNo updates available.');

    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, 'updated=false\n');
    }
  }
}

main();
