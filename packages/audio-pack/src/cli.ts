import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, relative, resolve } from 'node:path';
import { type GabPackAssetInput, type GabPackFormat, packGabBank } from './gab';

function collectWavFiles(targetPath: string, rootBase: string, out: Array<{ name: string; filePath: string }>): void {
  const st = statSync(targetPath);
  if (st.isDirectory()) {
    const entries = readdirSync(targetPath).sort();
    for (const entry of entries) {
      collectWavFiles(resolve(targetPath, entry), rootBase, out);
    }
    return;
  }
  if (extname(targetPath).toLowerCase() === '.wav') {
    const rel = relative(rootBase, targetPath).replace(/\\/g, '/');
    const name = rel.replace(/\.wav$/i, '') || basename(targetPath, extname(targetPath));
    out.push({ name, filePath: targetPath });
  }
}

export function runCli(argv: readonly string[]): number {
  let outFile = 'sounds.gab';
  let format: GabPackFormat = 'adpcm';
  const inputs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: gerry-audio-pack <wav-or-dir...> -o <output.gab> [--format adpcm|pcm-i16]',
      );
      return 0;
    } else if (arg === '-o' || arg === '--out') {
      const next = argv[++i];
      if (!next) {
        console.error('Missing path after -o/--out');
        return 1;
      }
      outFile = next;
    } else if (arg === '-f' || arg === '--format') {
      const next = argv[++i];
      if (next !== 'adpcm' && next !== 'pcm-i16') {
        console.error(`Invalid format "${next}": expected adpcm or pcm-i16`);
        return 1;
      }
      format = next;
    } else {
      inputs.push(arg);
    }
  }

  if (inputs.length === 0) {
    console.error('No input WAV files or directories specified.');
    return 1;
  }

  const collected: Array<{ name: string; filePath: string }> = [];
  for (const inp of inputs) {
    const abs = resolve(process.cwd(), inp);
    const st = statSync(abs);
    const base = st.isDirectory() ? abs : dirname(abs);
    collectWavFiles(abs, base, collected);
  }

  if (collected.length === 0) {
    console.error('No .wav files found in the specified inputs.');
    return 1;
  }

  const bankInputs: GabPackAssetInput[] = collected.map((item) => ({
    name: item.name,
    wavBytes: readFileSync(item.filePath),
    format,
  }));

  const gabBytes = packGabBank(bankInputs);
  const absOut = resolve(process.cwd(), outFile);
  mkdirSync(dirname(absOut), { recursive: true });
  writeFileSync(absOut, gabBytes);
  console.log(
    `[gerry-audio-pack] Packed ${bankInputs.length} asset(s) -> ${absOut} (${gabBytes.byteLength} bytes, format=${format})`,
  );
  return 0;
}

// Run CLI only when invoked as main entry script
if (
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url.endsWith(basename(process.argv[1]))
) {
  process.exitCode = runCli(process.argv.slice(2));
}
