#!/usr/bin/env node
import { runCreateGerryGame } from '../src/index.mjs';

const code = await runCreateGerryGame(process.argv.slice(2));
process.exit(code);
