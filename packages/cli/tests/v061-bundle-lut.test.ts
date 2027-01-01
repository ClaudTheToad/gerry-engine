import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cookBundle } from '../src/index.mjs';
import { collectSceneBundleInputs } from '../../../tools/asset-cooker/bundle/cook-bundle.mjs';
import {
  GSCNB_ROLE,
  buildSceneBundle,
  inspectSceneBundle,
  unpackSceneBundle,
} from '../../../tools/asset-cooker/bundle/scene-bundle.mjs';
import { verifyCliCookerParity } from '../../../scripts/verify-packages.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('DEF-02: .gscnb bundling of environment.post.grade.lutUrl (.cube)', () => {
  it('collects, packs with GSCNB_ROLE.ENVIRONMENT, matches staged cooker output, and extracts .cube LUTs cleanly', async () => {
    const parity = verifyCliCookerParity(REPO_ROOT);
    expect(parity.ok, parity.errors.join('\n')).toBe(true);

    const root = makeTempDir('gerry-cli-lut-bundle-');
    const scenesDir = join(root, 'scenes');
    const lutsDir = join(root, 'assets/luts');
    mkdirSync(scenesDir, { recursive: true });
    mkdirSync(lutsDir, { recursive: true });

    const cubeText = [
      'TITLE "FoundryFilmic"',
      'LUT_3D_SIZE 2',
      '0.0 0.0 0.0',
      '1.0 0.0 0.0',
      '0.0 1.0 0.0',
      '1.0 1.0 0.0',
      '0.0 0.0 1.0',
      '1.0 0.0 1.0',
      '0.0 1.0 1.0',
      '1.0 1.0 1.0',
      '',
    ].join('\n');
    writeFileSync(join(lutsDir, 'filmic.cube'), cubeText, 'utf8');

    const scenePath = join(scenesDir, 'look.gscene.json');
    writeFileSync(
      scenePath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        environment: {
          preset: 'golden-hour',
          post: {
            grade: {
              lutUrl: '../assets/luts/filmic.cube',
              lutIntensity: 0.75,
            },
          },
        },
      }),
      'utf8',
    );

    const collected = collectSceneBundleInputs(scenePath, { rootDir: root });
    const collectedManifest = collected.manifest as {
      environment: { post: { grade: { lutUrl: string; lutIntensity: number } } };
    };
    expect(collectedManifest.environment.post.grade.lutUrl).toBe('assets/luts/filmic.cube');
    expect(collected.assets).toHaveLength(1);
    expect(collected.assets[0]).toMatchObject({
      path: 'assets/luts/filmic.cube',
      roleCode: GSCNB_ROLE.ENVIRONMENT,
    });

    const bundleBytes = buildSceneBundle({
      manifest: collected.manifest,
      entries: collected.assets.map((asset) => ({
        path: asset.path,
        data: asset.data,
        role: asset.roleCode,
      })),
    });
    const summary = inspectSceneBundle(bundleBytes);
    expect(summary.entries).toContainEqual(
      expect.objectContaining({
        path: 'assets/luts/filmic.cube',
        roleCode: GSCNB_ROLE.ENVIRONMENT,
        role: 'environment',
      }),
    );

    const unpacked = unpackSceneBundle<{
      environment: { post: { grade: { lutUrl: string; lutIntensity: number } } };
    }>(bundleBytes);
    expect(unpacked.manifest.environment.post.grade.lutUrl).toBe('assets/luts/filmic.cube');
    expect(unpacked.manifest.environment.post.grade.lutIntensity).toBe(0.75);
    expect(unpacked.getText('assets/luts/filmic.cube')).toBe(cubeText);

    const stagedCookerMod = (await import(
      pathToFileURL(resolve(REPO_ROOT, 'packages/cli/cooker/bundle/cook-bundle.mjs')).href
    )) as {
      cookSceneBundleFile: (
        scenePath: string,
        outPath: string,
        opts?: { rootDir?: string },
      ) => unknown;
    };
    const cliOut = join(root, 'dist/cli.gscnb');
    const stagedOut = join(root, 'dist/staged.gscnb');
    cookBundle(scenePath, cliOut, { root });
    stagedCookerMod.cookSceneBundleFile(scenePath, stagedOut, { rootDir: root });
    expect(new Uint8Array(readFileSync(cliOut))).toEqual(bundleBytes);
    expect(new Uint8Array(readFileSync(stagedOut))).toEqual(bundleBytes);
  });

  it('rejects missing and escaping .cube LUT paths during bundle collection', () => {
    const root = makeTempDir('gerry-cli-lut-reject-');
    const scenesDir = join(root, 'scenes');
    mkdirSync(scenesDir, { recursive: true });

    const missingScene = join(scenesDir, 'missing-lut.gscene.json');
    writeFileSync(
      missingScene,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        environment: {
          post: {
            grade: { lutUrl: '../assets/luts/missing.cube' },
          },
        },
      }),
      'utf8',
    );
    expect(() => collectSceneBundleInputs(missingScene, { rootDir: root })).toThrow(
      /Missing referenced asset/i,
    );

    const traversalScene = join(scenesDir, 'traversal-lut.gscene.json');
    writeFileSync(
      traversalScene,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        environment: {
          post: {
            grade: { lutUrl: '../../outside.cube' },
          },
        },
      }),
      'utf8',
    );
    expect(() => collectSceneBundleInputs(traversalScene, { rootDir: root })).toThrow(
      /traversal|outside|escaping/i,
    );
  });
});
